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
- **Fix:** Inspect the node name, session, upstream address and port of each forward. Run `hatchabot reach off` to retry. If the proxy could not bind because its address was in use, identify the service listening there before changing its mount. A foreground mount belongs to its originating session. Ask the Tailscale administrator to resolve old node names and unidentified destinations. Hatchabot never closes its own port (it is your way in), so until such a forward is gone, stop Hatchabot. Verify those forwards are gone before running `hatchabot reach on` to publish the guarded listener. A forward to the listener for tailscale serve (127.0.0.1:8094) has a line of its own since HB-1861: see "Tailnet devices get "This address is closed while Tailscale Funnel publishes it"".
- **Fixed in:** `v2.211.0`; its own line for the listener for tailscale serve: `v2.211.0` (HB-1861)
- **Code:** `src/doctor.ts` — `publicAccessLines`

### `hatchabot doctor`: "Public access is ON …, but N safeguards are off: the public address answers 503"
- **Check:** the doctor lists each safeguard with ✓/✗ under that line.
- **Cause:** public access refuses to serve until every safeguard holds (second factor for admins, automatic upgrades, invited-only, and the rest).
- **Fix:** fix each ✗ line as it says, or `hatchabot reach off`.
- **Fixed in:** —
- **Code:** `src/doctor.ts` — `publicAccessLines`; `src/api/safeguards.ts` — `evaluateSafeguards`

### Automatic upgrades are not on: "The channel timer's service could not be read", though its file can be read
- **Symptom:** public access is refused, or its automatic-upgrades safeguard has a ✗, with "The channel timer's service could not be read, so the channel it follows is unknown."
- **Check:** `cat ~/.config/systemd/user/hatchabot-follow-channel.service` works, and its `ExecStart` line runs something other than `follow-channel.sh`, or names no channel after it. Neither `<install>/data/channel` nor `~/.config/hatchabot/channel` is there.
- **Cause:** a service that names no channel was taken for one that could not be read.
- **Fix:** `scripts/follow-channel.sh --install stable` writes the service again, with this install and its channel. After upgrading the words are "The channel timer's service names no install or channel to follow."
- **Fixed in:** `v2.212.0` (HB-1244).
- **Code:** `src/ops/autoUpgrade.ts` — `autoUpgradeStatus`
### At the public address everyone gets "Too many requests. Try again in a minute."
- **Symptom:** now and then, for up to a minute, every visitor at the public address gets this answer (429), people already signed in too. The private address works.
- **Check:** it ends with the clock's minute; the log shows one address asking again and again.
- **Cause:** one address may send 600 requests a minute, and everyone together 3,000. What was refused to one address was counted for everyone as well, so a single visitor's flood used up the whole.
- **Fix:** upgrade: only what an address's own limit lets through counts for everyone. A flood from many addresses can still use it up.
- **Fixed in:** `v2.213.0` (HB-2180).
- **Code:** `src/api/publicAccess.ts` — `overCeiling`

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

### Turn on public access says only "Turn on Funnel (EIO)"

- **Symptom:** every safeguard has its check mark, and **Turn on public access** (or `hatchabot reach on`) answers "Turn on Funnel (EIO)" with nothing more. The service's log has no reason either. **Turn on HTTPS** on the same machine says "Access denied: serve config denied".
- **Check:** `tailscale debug prefs | grep OperatorUser` prints nothing, or names a user other than the one Hatchabot runs as.
- **Cause:** on Linux, Tailscale takes a change of its settings only from root or the user it has as its operator, and says so; Hatchabot dropped Tailscale's words, since they can carry a link with the machine's id.
- **Fix:** run `sudo tailscale set --operator=$USER` once, as the user Hatchabot runs as, then turn public access on again. Upgrade to be told: the page, `hatchabot reach on` and the log (`public.funnel_refused`) now give Tailscale's reason and what to run, for this and for anything else it refuses.
- **Fixed in:** `v2.212.0` (HB-2108).
- **Code:** `src/ops/tailnet.ts` — `funnelRefusal`, `funnelOn`; `src/api/machine/reachRoutes.ts` — `registerReachRoutes`; `web/app/signin.js` — `reachTurnOn`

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
- **Fix:** upgrade, or restart the service. If Use for links refuses with ".env already sets HATCHABOT_PUBLIC_URL=… — change it there if you meant to.", change or remove that line, then use it again. After upgrading, the page, invitations, reset links, the allowed origins and the cookie's Secure flag change at once (and, with no public-access address set, the passkey and the public door's origins). Sign-in links (with HATCHABOT_SIGNIN_KEY_FILE set) work at the new address at once too, and until a restart also at the one the service started with; Use for links says to restart then (`restartNeeded: true`, HB-1314, HB-1388).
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
- **Fix:** set `HATCHABOT_PROXY_PORT` to a free port in `.env`, then restart Hatchabot; `hatchabot doctor` checks it. Your tailnet address still leads to the old port: point it at the new one with `tailscale serve --bg http://127.0.0.1:<port>`. **Turn on HTTPS** leaves the old entry alone, since Hatchabot cannot tell it from another program's, and gives this command (HB-2057).
- **Fixed in:** `v2.192.0` (HB-1239)
- **Code:** `src/api/proxyListener.ts` — `openProxyListener`; `src/ops/tailnet.ts` — `listenerDownWords`, `proxyPort`; `src/doctor.ts`

### Another program's tailnet address opens Hatchabot after a start (`HATCHABOT_BIND` is an address on your network)
- **Symptom:** with `HATCHABOT_BIND` set to an address on your network (not `0.0.0.0`, `::`, `127.0.0.1` or `localhost`), something else `tailscale serve` published on this machine at `127.0.0.1` or `localhost` and Hatchabot's port (8080 unless `PORT` says otherwise) opens Hatchabot at its tailnet address after Hatchabot started, or after **Move it to port 8094** in the setup guide.
- **Check:** `tailscale serve status` shows that entry as `proxy http://127.0.0.1:8094`; the service log has `tailscale.serve_repointed` naming it; `ss -ltnp` shows the other program, not Hatchabot, on `127.0.0.1:<PORT>`.
- **Cause:** at each start, and from the setup guide, Hatchabot moved every serve entry on this machine's loopback at its own port to its listener for serve, whether or not its own listener was on loopback. With a bind to a network address alone, such an entry reaches another program, or nothing.
- **Fix:** upgrade: Hatchabot now moves, and names as left, only an entry that reaches an address its own listener holds (the same address; `0.0.0.0` takes IPv4 loopback, `::` both; `localhost` a loopback or wildcard address). Point the other program's entry back with its own command, such as `tailscale serve --bg --https=443 http://127.0.0.1:<its port>`. The setup guide, `hatchabot doctor` and the address Hatchabot shows (its QR code and invite links) judge serve's entries the same way since: see the next entry.
- **Fixed in:** `v2.211.0` (HB-2057)
- **Code:** `src/ops/tailnet.ts` — `repointServe`, `reachesHeld`, `HeldAddress`; `src/api/bootListeners.ts` — `openTailnetProxy`; `src/orchestrator/reach/tailscaleSetup.ts` — `serve`, `mainAddresses`; `src/api/routes.ts` — `createReach`

### Setup guide: "Not on your tailnet yet. Tailscale serve sends … but Hatchabot listens on … only"
- **Symptom:** with `HATCHABOT_BIND` set to an address on your network, the setup guide's HTTPS step says "Not on your tailnet yet. Tailscale serve sends <name>:443 to 127.0.0.1:8080, but Hatchabot listens on 192.0.2.20:8080 only, so that is another program's, and Hatchabot leaves it as it is." with a command; **Move it to port 8094** or **Turn on HTTPS** answers the same words; `hatchabot doctor` says "Tailscale up (<name>), but nothing it serves reaches Hatchabot"; the start's log has `tailscale.serve_other_program`. Before the fix: the step said "Point Tailscale serve at its own port" and that every device on the tailnet shared one sign-in limit, Move (and each start) took the other program's entry and pointed it at Hatchabot (the entry above), the command offered (`tailscale serve --bg http://127.0.0.1:8094`) would have taken the other program's address too, and the QR code and invite links could show the other program's address as Hatchabot's. Only an entry at your tailnet address itself (443, `/`) is in the way: one on another HTTPS port or under a path leaves 443 free, and **Turn on HTTPS** serves Hatchabot there as before (the start's log then says so).
- **Check:** `tailscale serve status` shows the entry to `127.0.0.1:<PORT>` (or `localhost`); `ss -ltnp` shows another program there, and Hatchabot on the address `HATCHABOT_BIND` names.
- **Cause:** that entry is another program's: Hatchabot does not listen on loopback. It is not a fault; nothing on your tailnet reaches Hatchabot yet.
- **Fix:** to reach Hatchabot on your tailnet too, serve it beside that program on another HTTPS port: `tailscale serve --bg --https=8444 http://127.0.0.1:8094` (the listener for serve, `HATCHABOT_PROXY_PORT`). 8444 is a port Funnel cannot publish (Funnel takes only 443, 8443 and 10000), so turning public access on or off never touches it; never use 8443, public access's port. Its address is then `https://<name>:8444`, which the guide shows and offers for links. To leave it off the tailnet, do nothing. If Tailscale's serve configuration cannot be read as JSON (an old CLI), Hatchabot gives no address beside another program's entry rather than perhaps that program's.
- **Fixed in:** `v2.211.0` (HB-2057)
- **Code:** `src/ops/tailnet.ts` — `tailnetInfo`, `otherProgramWords`, `serveElsewhereCommand`, `SERVE_BESIDE_PORT`, `takesTailnetRoot`, `ServeOther`, `listenerDownWords`, `serveLeftOnMainPort`; `src/orchestrator/reach/tailscaleSetup.ts` — `status`, `serve`; `src/orchestrator/reach/appAddress.ts` — `createAppAddress`; `src/doctor.ts` — `boundAddresses`; `web/app/setup.js` — `tailnetStepBody`

### Off answers 409 for a Funnel forward to Hatchabot's own port with `HATCHABOT_BIND=::`
- **Symptom:** with `HATCHABOT_BIND=::` (or an IPv4-mapped address such as `::ffff:127.0.0.1`), turning public access off, or a held-Off start, refuses with "Public cleanup is incomplete. Remove Funnel entry (EIO). Hatchabot's own Funnel forward reaches another program that listens at http://127.0.0.1:<PORT> now, and could not be removed. Run tailscale funnel --https=<port> --set-path=/ off." (the words before this fix), or "Something listens at http://127.0.0.1:<PORT>, a port of Hatchabot's at an address this process does not hold, so Hatchabot cannot tell whether the Funnel forward to it is its own or another program's", though Hatchabot is what listens there.
- **Check:** `tailscale funnel status` shows a forward to `127.0.0.1:<PORT>`; `ss -ltnp` shows Hatchabot alone on `[::]:<PORT>`.
- **Cause:** the switch counted `::` as IPv6 alone, so it did not know `127.0.0.1` was its own listener, and an IPv4-mapped bound address as no IPv4 address at all. Node opens `::` for both families.
- **Fix:** upgrade: the app's own `::` holds IPv4 too, and an IPv4-mapped address is that IPv4 address, so the forward is removed as Hatchabot's. Until then, remove it with the command the refusal gives. The memory search door, which Docker publishes, still counts `::` as IPv6 alone.
- **Fixed in:** `v2.211.0` (HB-2057)
- **Code:** `src/ops/tailnet.ts` — `listenerOwns`, `ListenerBinding`; `src/api/machine/reachRoutes.ts` — `createPublicSwitch`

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
- **Fixed in:** `v2.204.0` (HB-1654)
- **Code:** `src/api/signIn/secondFactor.ts` — `registerSecondFactorRoutes`. `src/api/console/consoleRoutes.ts` — `registerConsoleRoutes`.

### A public bot-token lockout has no entry in the security record

- **Symptom:** Bot-token checks start answering 429 after repeated refusals, but the public security record has no matching failure burst.
- **Check:** Compare the time and account of the refused bot-pool or agent setup request with the failure bursts in Settings → You → Reach it from anywhere → Record.
- **Cause:** In the unreleased two-phase registration, both routes counted the failure directly and missed the public recorder.
- **Fix:** Use the corrected route composition. It passes the configured sign-in throttle to both token checks.
- **Fixed in:** `v2.204.0` (HB-1654)
- **Code:** `src/api/chat/channelRoutes.ts` — `registerChannelRoutes`. `src/api/agents/agentSecretRoutes.ts` — `registerAgentSecretRoutes`.

### Public access briefly opens during recovery from an interrupted switch

- **Symptom:** At restart the public listener opens while Hatchabot is rolling back an unfinished change to public access.
- **Check:** In the security record, look for `public.recovered` with `when` set to `status` during startup. Compare its time with the startup log for the public listener.
- **Cause:** An owner's private status request could start rollback before startup read the saved setting. Startup could then use the old setting while Funnel was still being removed.
- **Fix:** Upgrade to the build with the startup ordering fix. With a pending switch, Hatchabot binds the private port and answers connections accepted during rollback with 503 starting, including HTTP and WebSocket upgrades on either localhost binding. A disconnected upgrade can be retried on a fresh private connection while recovery continues. If recovery throws, the private address stays available and the public listener stays closed.
- **Fixed in:** `v2.204.0` (HB-1654)
- **Code:** `src/index.ts` — `start`. `src/api/bootListeners.ts` — `listenerPhase`. `src/api/machine/reachRoutes.ts` — `createPublicSwitch`.

### Public cleanup is incomplete and the public listener is closed

- **Symptom:** The private address works. Settings or `hatchabot reach status` reports incomplete public cleanup, and the owner may have a security notice after restart.
- **Check:** Run `hatchabot doctor`. A pending-switch read error such as `EACCES` indicates a permission problem. `ELOOP` indicates a symbolic link. `EINVAL` can indicate a FIFO, directory or invalid target in the note. Off can also report a settings readback or Funnel removal failure.
- **Cause:** An interrupted switch may have used different ports from today's settings. Hatchabot records each target before removal and retains failed targets across further port changes.
- **Fix:** From the private address, check the contents and service account permissions of the note beside the settings file. Restore a readable regular file and preserve its recorded ports. Restore the service account's access and run `hatchabot reach off`. If settings verification failed, check the saved public setting and URL, including pre-rename names. On a Mac, `ENOTSUP` means the verifier found shell logic or a name outside the service settings it accepts. It can check comments and literal assignments to `PORT`, `HATCHABOT_*` and `AGENTCLAW_*`. Check the other lines before retrying Off. If Funnel removal failed, run the displayed command. When the remaining forwards need different commands or their HTTPS port is uncertain, run `hatchabot reach off`. Settings keeps the warning and **Retry cleanup** when a status refresh cannot confirm cleanup. Status can finish rollback once the note is readable, or you can retry Off after fixing the reported problem.
- **Fixed in:** `v2.204.0` (HB-1702)
- **Code:** `src/ops/publicIntent.ts` — `readPublicIntent`. `src/api/machine/reachRoutes.ts` — `createPublicSwitch`. `src/index.ts` — `start`. `src/doctor.ts` — `publicAccessFacts`.

### Public access came back after a restart, although it was turned off

- **Symptom:** Off answered that public cleanup is incomplete (`Clear public settings (EACCES)` or `Write switch note`), and after the next restart the public address answered again.
- **Check:** Can the service account write the folder that holds its settings file, and does the file exist? Is `HATCHABOT_PUBLIC_ACCESS=funnel` still active there? On a release with the fix, `hatchabot doctor` says "Turning public access off has not finished", and the owner has a `public.recover_failed` notice after each start.
- **Cause:** With the settings folder read-only, Off could neither write its switch note nor clear the saved setting. It closed the listener and answered 409, but the next start saw the saved setting and no note, and opened the public listener again. If removing Funnel's entry had failed too, public access resumed.
- **Fix:** Upgrade. An Off the settings folder cannot keep is then held in the database beside the data: each start and each look at Settings → You → Reach it from anywhere tries the cleanup again and keeps the public listener closed, and On is refused, until it finishes. Once Hatchabot's own Funnel entry is verified gone, those retries turn off only what lands on the public listener, so another service published on that HTTPS port meanwhile stays.
  - Give the service account write access to its settings folder, then run `hatchabot reach off` (or restart). Its answer names the step that still fails.
  - If the settings file is missing, create an empty one where `HATCHABOT_ENV_FILE` points (`.env` in the install folder by default), then run `hatchabot reach off`.
  - If Off's answer mentions "Nothing could keep this decision", neither the note nor the database could be written (usually a full disk): see the next entry.
- **Fixed in:** `v2.204.0` (HB-1707)
- **Code:** `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `readRecord`. `src/ops/publicIntent.ts` — `readCleanupRecord`, `keepCleanupRecord`, `releaseCleanupRecord`. `src/store/publicCleanupStore.ts` — `PublicCleanupStore`. `src/doctor.ts` — `publicAccessFacts`, `offHeld`.

### Public access came back after a restart that followed an Off on a full disk

- **Symptom:** Off closed the public listener but reported a full disk. After a restart the saved Funnel setting took effect again.
- **Check:** Read Off's answer. If it says “a restart can turn public access back on”, neither the cleanup record, settings nor the empty mark could keep Off. Look for `public.off_unkept` in the stop log and check whether `HATCHABOT_PUBLIC_ACCESS=funnel` is still saved.
- **Cause:** A full disk can refuse the switch note, the database write and the settings edit. A full directory or exhausted inodes can also prevent creating an empty file beside the database. Without that mark the doctor can only report the saved setting, even while the running service holds Off.
- **Fix:** Free space or restore write access to the settings and database folders, then run `hatchabot reach off` from the private address. Each status check and the stop retry the decision. If the process has already stopped with no mark and the saved setting is still on, comment out `HATCHABOT_PUBLIC_ACCESS` and `HATCHABOT_PUBLIC_ACCESS_URL` before restarting. If a mark survived, the listener stays closed across restarts. Reach settings explains why and offers **Turn on public access** when the safeguards pass.
  The stop reserves time for the database checkpoint and close. If its settings readback times out, the log can say `public.off_unkept` even after the file was cleared. Check the saved setting.
- **Fixed in:** `v2.204.0` added the in-memory hold; recovery from a surviving mark is in `v2.206.0` (HB-1761).
- **Code:** `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `unkept`, `settingsCleared`, `inTime`, `stopReserveMs`, `unkeptOff`, `marked`. `src/ops/publicSettings.ts` — `verifyPublicSettingsOff`. `src/ops/publicIntent.ts` — `switchTargets`, `markedTarget`. `src/doctor.ts` — `publicAccessLines`.

### `hatchabot doctor` says public access is on and advises `hatchabot reach on`, which Hatchabot refuses

- **Symptom:** The saved settings say Funnel is on, although the service closed its public listener after an incomplete Off.
- **Check:** Run `hatchabot doctor`. Check the database folder for an empty file named `hatchabot.sqlite.public-off-unkept.<pid>.<boot-id>`, or one ending at the PID from an earlier release. After startup, a recovered mark is also reported in Reach settings and the log (`public.off_held`).
- **Cause:** The doctor reads the saved settings, database and mark. An unwritable database folder or exhausted inodes can prevent even an empty mark. Without a saved Off or a cleanup record, the doctor then reports the saved On and a restart can reopen the listener. The service retries the mark at each cleanup attempt.
- **Fix:** A PID in use may belong to another process. Check Reach at the private address. If cleanup is incomplete, free space and run `hatchabot reach off` to finish. If the holder stopped with a mark, start Hatchabot normally. It stays private until the owner chooses **Turn on public access** at the private address or runs `hatchabot reach on`. A Linux mark records the kernel boot ID. A Mac uses the boot session UUID. Both survive wall-clock adjustments. If the boot ID is unavailable, a new mark uses the PID for diagnostics. A legacy PID-only mark uses its modification time and estimated boot time. Startup honours every surviving mark independently of this diagnostic. If Reach says it cannot check the database folder, restore the service account’s read access and reopen Reach. Reach resumes saved public access once it can read the directory, find no mark and verify the forward to the public listener. If the forward is missing, choose **Retry cleanup** and then **Turn on public access** to publish it again. On a migrated install, check read access to the old checkout and the linked data folder. If startup says “Cannot verify held-Off startup”, run `tailscale funnel status`, remove any forward to a Hatchabot port and restart once status is readable. Other published services can stay at their own ports. Give a dynamically allocated private listener a fixed port if Funnel still publishes other services.
- **Fixed in:** `v2.205.0` (HB-1726) for the mark the doctor reads; in `v2.206.0` (HB-1761) a start that finds one keeps public access off.
- **Code:** `src/ops/publicOffMark.ts` — `markUnkeptOff`, `unkeptOffMarks`, `unkeptOffHolders`, `clearUnkeptOffMarks`, `OFF_MARK`; `src/domain/processAlive.ts` — `writerAlive`; `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `syncMark`; `src/store/publicCleanupStore.ts` — `file`; `src/doctor.ts` — `publicAccessFacts`, `publicAccessLines`, `offUnkept`.

### Another program's pages are on the internet since public access was turned on, or On is refused because of one

- **Symptom:** A program you serve on your tailnet only, at the public address's port (8443 unless set otherwise), opens from the internet too, and still does after Off. Since the fix: turning public access on is refused with "Tailscale serves …:8443/photos → … for your tailnet only", or a notice says "Tailscale Funnel publishes … at the same port as Hatchabot's public address".
- **Check:** `tailscale funnel status` lists the program's path under the same address and port as Hatchabot. `hatchabot doctor` names it (since the fix).
- **Cause:** Funnel opens a whole address and port. Turning public access on opened port 8443, with every path other programs had there, and said nothing. Off removed Hatchabot's path only, and Funnel stays on for a port while any path is left on it.
- **Fix:** Upgrade. If you did not mean the program to be public, move it with the two commands shown, such as `tailscale serve --bg --https=8444 --set-path=/photos http://127.0.0.1:2342`, then `tailscale funnel --https=8443 --set-path=/photos off`. Or, with public access off, keep it where it is and close the port: `tailscale serve --bg --https=8443 --set-path=/photos http://127.0.0.1:2342`. To keep both where they are, the program on your tailnet and Hatchabot on the internet, take these steps in this order: turn public access off; close the old port with that last command; set `HATCHABOT_PUBLIC_FUNNEL_PORT=10000` in `.env` and restart Hatchabot; turn public access on again. The other port alone leaves the program on the internet. Hatchabot does not turn off what is public already: it cannot tell it from a program you published there yourself.
- **Fixed in:** `v2.212.0` (HB-2109).
- **Code:** `src/ops/tailnet.ts` — `funnelPreflight`, `funnelOn`, `publishedAt`, `publishedBeside`, `besideWords`, `stillPublicWords`; `src/api/machine/reachRoutes.ts` — `createPublicSwitch`; `src/api/bootListeners.ts` — `openSavedPublicListener`; `test/sharedFunnelPort.test.ts`

### Another program's address opens Hatchabot since Turn on HTTPS, or since public access was turned on

- **Symptom:** The address a program of yours had on your tailnet, `https://<name>` or `https://<name>:8443`, opens Hatchabot's sign-in page. It began when **Turn on HTTPS** was pressed (`https://<name>`), or when public access was turned on (`:8443`). Since the fix both are refused instead, naming the program: "Tailscale serve sends <name>:443 to 127.0.0.1:8123, but Hatchabot listens on … only, so that is another program's", or "Tailscale serves <name>:8443/ → …: public access at port 8443 would take that address from it."
- **Check:** `tailscale serve status` lists `/` at that address with Hatchabot's port (8094, or 8092 for the public address), not the program's.
- **Cause:** Tailscale keeps one target for each address and path. Hatchabot set its own without looking at what was there.
- **Fix:** Upgrade. Give the program its address back with the command you served it with, such as `tailscale serve --bg http://127.0.0.1:8123`, then serve Hatchabot beside it: `tailscale serve --bg --https=8444 http://127.0.0.1:8094`. For the public address, turn public access off first, then either move the program or give the public address another port, as the refusal says. If the entry named was Hatchabot's own, from before `HATCHABOT_PROXY_PORT` or `HATCHABOT_PUBLIC_PORT` was changed, run the refusal's last command instead.
- **Fixed in:** `v2.212.0` (HB-2057).
- **Code:** `src/ops/tailnet.ts` — `tailnetInfo`, `otherProgramWords`, `takesTailnetRoot`, `funnelPreflight`, `funnelOn`; `src/orchestrator/reach/tailscaleSetup.ts` — `createTailscaleSetup`; `test/sharedFunnelPort.test.ts`

### Turning public access off removes another service on the same Funnel port

- **Symptom:** Another service's URL stops answering after Off or startup recovery. Older clients may instead ask for confirmation to remove several handlers.
- **Check:** Run `tailscale funnel status`. Compare the node name, paths and upstream addresses listed on the shared port. In `tailscale funnel status --json`, check every published port for a forward to a private listener. For the sibling, verify its handler, its `AllowFunnel` flag and any previously listed `TCP` listener. The local service log records the attempted mount and the CLI’s refusal under `public.funnel_cleanup`. If cleanup already ran, compare the listing with the other service's configured mount.
- **Cause:** Hatchabot selected a matching destination but passed only its HTTPS port to Tailscale. That command selects every mount on the port.
- **Fix:** Upgrade Hatchabot and retry with `hatchabot reach off`. If a sibling lost publication, restore it from that service’s original configuration and check its URL externally. For a refused private forward to the app's own port, keep Hatchabot stopped until you confirm its exposure has ended; one to the listener for tailscale serve Hatchabot closes itself (see "Tailnet devices get "This address is closed while Tailscale Funnel publishes it""). If the proxy could not bind because its address was in use, identify the service listening there before changing its mount. A foreground mount belongs to its originating session. Ask the Tailscale administrator to resolve an old node name, an unknown destination or a client that cannot address a single mount. Once the forward is gone, restart Hatchabot.
- **Fixed in:** `v2.207.0` (HB-1853); a forward to the listener for tailscale serve, which Hatchabot closes itself: `v2.211.0` (HB-1861).
- **Code:** `src/ops/tailnet.ts` — `parseFunnelStatus`, `funnelOff`. `src/api/machine/reachRoutes.ts` — `removeFunnel`.

### Each status look turns off another service's Funnel entry, after an Off whose settings could not be cleared

- **Symptom:** Off answered that public cleanup is incomplete because of the settings (`Clear public settings` or `Verify public settings`), although removing Hatchabot's Funnel entry had worked. Since then, something else published with Tailscale Funnel on the same HTTPS port as Hatchabot's public address (8443 unless set otherwise) stops answering after each look at Settings → You → Reach it from anywhere, `hatchabot reach status` or a restart.
- **Check:** `tailscale funnel status` no longer lists the other service's entry after a look. The switch note beside the settings file (`.env.public-access-pending` beside `.env` by default) lists that HTTPS port, and on a release before the fix, without `"verified":true`. The security record has `public.recovered` after each look.
- **Cause:** The switch note kept only the ports of each target, and was rewritten only while some target was still published, keeping just those. A target whose removal had been verified was turned off in full again at every retry (`tailscale funnel --https=<port> off`), which takes whatever Funnel publishes at that HTTPS port. The database record had the mark already (HB-1707); the note did not.
- **Fix:** Upgrade: while the note holds the decision it now keeps every target, as the database record does, those still published unmarked and those verified gone marked (today's included, which each retry adds again), so later retries turn off only what lands on the public listener at a marked one. A note written before the fix reads as never verified. With the HB-1853 fix, that first retry also checks each mount before removing it. Fix the settings as "Public cleanup is incomplete and the public listener is closed" says, run `hatchabot reach off`, and publish the other service again with its own `tailscale funnel` command. Give Hatchabot's public address an HTTPS port of its own (`HATCHABOT_PUBLIC_FUNNEL_PORT`).
- **Fixed in:** `v2.204.0` (HB-1722; the case is older than HB-1722, and its review found it); the first retry after an upgrade checks each mount: `v2.207.0` (HB-1853)
- **Code:** `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `undo`, `marked`, `journaled`. `src/ops/publicIntent.ts` — `switchTargets`, `markedTarget`, `portPairs`, `verified`.

### On is refused with "Read cleanup record (EINVAL)"

- **Symptom:** Turning public access on answers "Public cleanup is incomplete. Read cleanup record (EINVAL)". `hatchabot reach off` answers the same and never clears it, and the public listener stays closed.
- **Check:** `hatchabot doctor` says "Turning public access off has not finished, and its record in the database cannot be read". `sqlite3 data/hatchabot.sqlite "SELECT targets FROM public_cleanup"` (or the database `HATCHABOT_DB` names) shows a row whose ports this release does not accept.
- **Cause:** The record of an unfinished Off (see the entry above) was damaged, or written by another release with other ports. Hatchabot cannot tell what that Off was meant to remove, so it keeps public access off and leaves the record for the owner.
- **Fix:** Run `tailscale funnel status` and turn off every entry that lands on the public port (`HATCHABOT_PUBLIC_PORT`, 8092 unless set). Verify the node name, owning session and upstream address before changing a mount. Ask the Tailscale administrator to resolve ambiguous entries. Confirm the matching forwards are gone. Then stop Hatchabot, delete the record with `sqlite3 data/hatchabot.sqlite "DELETE FROM public_cleanup"` (or the database `HATCHABOT_DB` names), and start it again.
- **Fixed in:** — (the way out, not a code fix; the record is new in `v2.204.0`, HB-1707)
- **Code:** `src/ops/publicIntent.ts` — `readCleanupRecord`. `src/api/machine/reachRoutes.ts` — `readRecord`. `src/doctor.ts` — `publicAccessLines`, `offHeld`.

### Another service's Funnel entry disappeared after turning public access on failed

- **Symptom:** Something else this machine published with Tailscale Funnel stopped answering: on the same HTTPS port as Hatchabot's public address (8443 unless set otherwise), or a program that listens on Hatchabot's public port itself (8092 unless `HATCHABOT_PUBLIC_PORT` says otherwise). Just before, `hatchabot reach on` failed: the public listener's port was in use, or Funnel already published a private port.
- **Check:** `tailscale funnel status` no longer lists the other service's entry. The security record has `public.recovered` after the failed attempt, or the attempt's answer named `EADDRINUSE`, or a Funnel refusal about a private port.
- **Cause:** A failed On, or the status look that retried its cleanup, removed whatever Funnel published on the configured HTTPS port, although that attempt had never asked Funnel for anything (HB-1707). And a public listener that never opened still counted as Hatchabot's by its address, so a forward to another program listening on that port was removed, on any HTTPS port (HB-1862). Hatchabot's own forward (`/` on its HTTPS port to `http://127.0.0.1:<public port>`, from an On that reached Funnel) is still removed when another program has taken the public port since, as before: it publishes that program, and the answer and the security record say it reached another program and was removed.
- **Fix:** Upgrade. The switch note says when an attempt has not reached its Funnel command, and its cleanup then removes only what lands on the public listener. A forward is Hatchabot's only while Hatchabot holds the listener it reaches, or when nothing answers there: another program's is left alone, and the answer (and Settings → You → Reach it from anywhere, `hatchabot reach status`) says so with the command that removes it if it was not yours. On now refuses before it changes anything when something already listens on the public port: "Something already listens on 127.0.0.1:P: choose another HATCHABOT_PUBLIC_PORT or stop it." Publish the other service again with its own `tailscale funnel` command, and give Hatchabot's public address a port and an HTTPS port of its own (`HATCHABOT_PUBLIC_PORT`, `HATCHABOT_PUBLIC_FUNNEL_PORT`).
- **Fixed in:** `v2.204.0` (HB-1707); `v2.211.0` (HB-1862)
- **Code:** `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `registerReachRoutes`, `publicFor`, `removeFunnel`. `src/ops/tailnet.ts` — `funnelOn`, `beforeChange`, `funnelOff`, `onlyTargeting`, `probeListener`, `connectListener`. `src/api/publicAccess.ts` — `publicBinding`. `src/ops/publicIntent.ts` — `beforeFunnel`.

### Another service's Funnel entry disappeared after a status look or `hatchabot doctor` removed a leftover

- **Symptom:** Something else this machine published with Tailscale Funnel on the same HTTPS port as Hatchabot's public address (8443 unless set otherwise) stopped answering while public access was off. Just before, Settings → You → Reach it from anywhere or `hatchabot reach status` found a leftover Funnel entry and removed it, or `hatchabot doctor` said the entry "has been removed".
- **Check:** `tailscale funnel status` no longer lists the other service's entry. The security record has `public.funnel_leftover` with `removed: true`, or the doctor printed "Tailscale Funnel pointed at the public listener's port … the entry has been removed".
- **Cause:** A forward to the public listener had been left on another HTTPS port (an Off that Tailscale refused, an entry made by hand). Removing it, the start, the status look and the doctor also turned off whatever Funnel published at Hatchabot's own HTTPS port, whatever that entry pointed at.
- **Fix:** Upgrade. The doctor reports the forward. Open Reach settings or run `hatchabot reach off` so the service can clean it up while it holds the switch lock. Publish the other service again with its own `tailscale funnel` command, and give Hatchabot's public address an HTTPS port of its own (`HATCHABOT_PUBLIC_FUNNEL_PORT`). Since HB-1862 a leftover is removed only when nothing answers at the public port: when another program listens there, its forward is left alone, nothing is recorded as removed, and the status look and the doctor say "Tailscale Funnel publishes another program that listens on Hatchabot's public port" with the command to remove it if it is not yours.
- **Fixed in:** `v2.204.0` (HB-1723), `v2.206.0` (HB-1761); `v2.211.0` (HB-1862)
- **Code:** `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `removeFunnel`. `src/doctor.ts` — `publicAccessFacts`, `publicAccessLines`, `publicPortOther`. `src/ops/tailnet.ts` — `funnelOff`, `onlyTargeting`, `probeListener`.

### Every start is refused after `hatchabot reach off` on an install without Tailscale, or with a slow one

- **Symptom:** On an install that has no `tailscale` command (reached through Caddy or another proxy), `hatchabot reach off` answered "Public cleanup is incomplete. Remove Funnel entry (EIO)", and from then on every start of Hatchabot is refused with "Cannot verify held-Off startup. Cannot read Tailscale Funnel status." The same happens on a machine whose Tailscale is too slow to answer when Hatchabot asks.
- **Check:** As the service's user and with the service's `PATH` (`systemctl show hatchabot -p Environment`, or the launchd plist), `command -v tailscale` finds nothing and none of `/usr/local/bin/tailscale`, `/snap/bin/tailscale`, `/usr/sbin/tailscale` or `/opt/homebrew/bin/tailscale` exists (or `tailscale funnel status --json` takes seconds, or fails). The settings folder holds `.env.public-access-pending` with `"verifyPrivate":true` beside the settings file, or the security record has `public.cleanup_incomplete`.
- **Cause:** Off could not ask Tailscale what Funnel publishes, so it could not verify that nothing reached Hatchabot's private listeners, and kept a note asking the next start to check. That start could not read Funnel's status either, and refused.
- **Fix:** Upgrade: with no Tailscale on the machine (no `tailscale` command on the service's `PATH` or at a known place, no tailscaled socket, no `/var/lib/tailscale` or other state folder, no Tailscale app, and no `HATCHABOT_TAILSCALE_BIN`), Funnel publishes nothing, so Off finishes and the next start goes ahead. A package removed but not purged leaves its state folder, which still holds its Funnel settings: purge it (`sudo apt purge tailscale`) or put the command back. When Tailscale is there but its command is not found or does not answer, Off and the start say where Hatchabot looked and to put the command at `/usr/local/bin/tailscale` or on the service's `PATH`, then to start Hatchabot again: each start checks again, so once Tailscale answers (`sudo systemctl restart tailscaled` if it hangs) the start goes ahead. A Tailscale that never answers still refuses the start: see the next entry. On an older release, delete `.env.public-access-pending` beside the settings file after confirming `tailscale funnel status` shows nothing that reaches Hatchabot (or that there is no Tailscale), then start Hatchabot. A start held off by a mark beside the database (`hatchabot.sqlite.public-off-unkept.<pid>…`) lets go of it once the saved settings read back off and Tailscale's listing shows no forward to a Hatchabot listener (HB-1861); while Tailscale does not answer, the start stays refused. Do not delete a mark while tailscaled is only stopped: it keeps its Funnel settings and restores them when it starts. If you removed Tailscale, remove what it left as well, so that none of `/var/lib/tailscale`, `/var/snap/tailscale`, `/Library/Tailscale` or the Tailscale app is left (on Debian or Ubuntu, `sudo apt purge tailscale` does it): the next start finds no Tailscale, goes ahead, and lets go of the marks once the settings read back off (`hatchabot doctor` says so).
- **Fixed in:** `v2.211.0` (HB-2047); a mark let go at the start: `v2.211.0` (HB-1861)
- **Code:** `src/ops/tailnet.ts` — `findBin`, `KNOWN_TAILSCALE`, `funnelStatus`, `funnelOff`. `src/api/machine/reachRoutes.ts` — `createPublicSwitch`.

### Hatchabot does not start while Tailscale is stopped or slow ("Cannot verify held-Off startup. Cannot read Tailscale Funnel status.")

- **Symptom:** turning public access off answered 409 because Tailscale did not answer. From then on Hatchabot does not start ("Cannot verify held-Off startup. Cannot read Tailscale Funnel status. Tailscale did not answer: …") while Tailscale is stopped, or takes more than a few seconds as the machine boots.
- **Check:** `time tailscale funnel status --json` fails or takes seconds. A file ending in `.public-access-pending` is beside the settings file, or one with `.public-off-unkept.` in its name beside the database.
- **Cause:** that Off left a note for the next start: make sure that nothing on the internet still reaches Hatchabot through Funnel. A start that cannot read what Funnel publishes is refused, on purpose. It waited 4 seconds for the answer.
- **Fix:** get Tailscale to answer (`sudo systemctl restart tailscaled`; for one that was removed, `sudo apt purge tailscale`). The service tries again every few seconds by itself and starts once Tailscale answers. After upgrading, a start waits up to 20 seconds for the answer and asks again meanwhile, so a Tailscale that is only slow, or comes up after Hatchabot, no longer stops it.
- **Fixed in:** `v2.213.0` (HB-2047).
- **Code:** `src/ops/tailnet.ts` — `funnelStatusForStart`. `src/api/machine/reachRoutes.ts` — `createPublicSwitch`.

### "Use this address for links" answers "That does not look like an address to write."
- **Symptom:** another program holds this machine's tailnet address, so Hatchabot is served beside it with the setup guide's command, at this machine's tailnet address with `:8444`. The guide shows that address as working, and its button to use it for links is refused with these words.
- **Check:** the address the guide shows ends in a port.
- **Cause:** only an address without a port was taken.
- **Fix:** upgrade. Until then set `HATCHABOT_PUBLIC_URL` to that address in the settings file and restart Hatchabot.
- **Fixed in:** `v2.213.0` (HB-2183).
- **Code:** `src/ops/tailnet.ts` — `writePublicUrl`

### Off cannot finish, or Hatchabot does not start, because Funnel forwards to another machine on the same port number
- **Symptom:** Tailscale Funnel on this machine publishes something on another one (a NAS, say) whose port number is also Hatchabot's, usually 8080. Settings → You → Reach it from anywhere and `hatchabot doctor` say Funnel is pointed at a private port, Off answers that a forward is still there, and the next start stops at "Cannot verify held-Off startup".
- **Check:** `tailscale funnel status` lists `http://<the other machine's address>:8080`.
- **Cause:** only the port number of a forward was compared, not whose address it names.
- **Fix:** upgrade: an address none of this machine's interfaces has is another machine's, and its forward is left alone. A forward that names the other machine by a host name, or by an address of a tailnet or of Docker's networks, is still taken for Hatchabot's: use its LAN address, or give Hatchabot another port (`PORT`).
- **Fixed in:** `v2.213.0` (HB-2181).
- **Code:** `src/ops/tailnet.ts` — `anotherMachines`, `targetsPort`

### Tailnet devices get "This address is closed while Tailscale Funnel publishes it"

- **Symptom:** On your tailnet, Hatchabot's address (the `https://` one `tailscale serve` gives) answers only "This address is closed while Tailscale Funnel publishes it to the internet. The machine's owner can see why with hatchabot doctor." Agents' consoles do not connect. Settings → You → Reach it from anywhere at the machine's own address, or `hatchabot reach off` / `hatchabot reach status`, says "Hatchabot closed its tailnet address (the listener for tailscale serve, 127.0.0.1:8094) because Tailscale Funnel publishes it to the internet: …".
- **Check:** `tailscale funnel status` lists a forward to `http://127.0.0.1:8094` (or the port `HATCHABOT_PROXY_PORT` names) on some HTTPS port. `hatchabot doctor` says "Tailscale Funnel publishes the listener for tailscale serve (127.0.0.1:8094) to the internet", and either that Hatchabot holds it closed or that the listener is serving it (nothing has found it yet: run `hatchabot reach off`); the doctor asks the listener itself, which answers it with that page while held. Before the fix of HB-1861's release review, the doctor read that page as a listener that "is not open" and said to set `HATCHABOT_PROXY_PORT` to a free port: do not, since another port leaves the forward to this one and takes your tailnet address away.
- **Cause:** That listener is where `tailscale serve` sends your tailnet, and Hatchabot believes the tailnet devices it names. A Funnel forward to it (made by hand, or one Off could not remove: Off removes only what it can tell is Hatchabot's, on the HTTPS ports it recorded) puts it on the internet, where visitors would count as your tailnet devices. Before the fix, the running listener went on serving them until the service stopped. Now, when Off, a failed On, or a look at Reach while a switch is pending (a note, a cleanup record, or an Off nothing on disk could keep) reads Funnel's listing and sees such a forward, Hatchabot keeps the port but closes the address: every request gets that page, a console's connection is refused, and connections already open are ended (the one asking gets its answer, then closes). A forward counts when its address at that port may be 127.0.0.1 (`localhost`, `0.0.0.0` and `[::ffff:127.0.0.1]` too, and a TCP forward); one to `[::1]`, another loopback address or a LAN address does not reach that listener and closes nothing. While Tailscale's listing cannot be read, or there is no `tailscale` command, nothing is closed: the address stays open until a forward is actually seen. The app's own port (8080 unless `PORT` says otherwise) is never closed.
- **Fix:** Remove the forward with the command the message names (`tailscale funnel --https=<port> --set-path=<path> off`), then open Reach at this machine's own address (`http://<this machine>:8080`) or run `hatchabot reach status`: the first look that finds no forward opens the tailnet address again, and so does a successful **Turn on public access**. While the switch note or the cleanup record cannot be read (Reach says "Read switch note" or "Read cleanup record"), a look does not check: choose **Retry cleanup** or run `hatchabot reach off` instead. A forward on 443 is your tailnet address itself made public, and removing it may take `tailscale serve` with it: the message then also gives `tailscale serve --bg http://127.0.0.1:8094` to put the tailnet address back. For a foreground session or a node name the CLI cannot select, the doctor gives the step instead (stop that session; ask the Tailscale administrator). A restart also works: the start first removes a forward to a Hatchabot listener on any HTTPS port, and is refused ("… remove forwards to Hatchabot before restarting", or "Tailscale did not answer" when the listing cannot be read) only while one it cannot remove is there (on 443, a foreground session, a node name the CLI cannot select, or a removal Tailscale refuses). A refused start's other steps say to run `hatchabot reach off` once Hatchabot starts, since that command needs the service. If Off's answer says "Nothing could keep the check a start makes for that forward" (a full disk refused the note, the database and the mark; the stop log says `public.private_unkept`), remove the forward before you restart, since that start will not look for it.
- **Fixed in:** `v2.211.0` (HB-1861)
- **Code:** `src/api/proxyListener.ts` — `holdProxy`, `releaseProxy`, `proxyHeld`, `HELD_PAGE`, `forwardsToServe`, `forwardsReaching`. `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `privateForwards`, `heldWords`, `recheck`, `publicSocket`, `tailscaleSilent`, `refusedStart`. `src/doctor.ts` — `publicAccessLines`, `privateForwards`, `passPending`, `probeProxyListener`, `heldWayBack`, `lookChecks`.

### Starting a second install removes the running install's public address

- **Symptom:** The running install loses its public address when a second install on the same host fails to start.
- **Check:** Look in the second install's log for `public.funnel_leftover` followed by `EADDRINUSE`. Check whether both installs use the same private and public ports.
- **Cause:** An unreleased startup change let the second install check for leftovers before binding its private port. With public access off, it could remove the running install's Funnel entry.
- **Fix:** Stop the competing install. From the running install's private address, turn public access off and back on to recreate its Funnel entry. Use the corrected build before starting a second install and give each install its own ports.
- **Fixed in:** `v2.204.0` (HB-1654)
- **Code:** `src/index.ts` — `start`. `src/api/machine/reachRoutes.ts` — `createPublicSwitch`.

### The guest password exception comes back after switching it off

- **Check:** At the private address, check the guest switch after a restart. Look for an active `AGENTCLAW_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR=1` in the service settings file. The invited-only switch has the same symptom with `AGENTCLAW_PUBLIC_INVITED_ONLY=1`. An embedded service can also show an old switch after stopping and starting in the same process.
- **Cause:** Off used to leave the pre-rename spelling in the file. Startup restored it. In an embedding, a write that finished after the shutdown deadline could put the old guest exception back into the replacement service.
- **Fix:** On a release with the fix, turn the affected switch off again. Off clears both spellings together. Each service start owns a fresh set of live overrides. A chat-only password guest then needs a second factor at the public address.
- **Fixed in:** `v2.204.0` (HB-1650).
- **Code:** `src/api/machine/reachRoutes.ts`, `src/ops/tailnet.ts` — `unsetEnvVar`, `src/config/liveSettings.ts` — `withServiceSettings`.

### A public switch refuses to save because of the settings file layout

- **Check:** The switch reports a bare carriage return or multiple assignments on an export line. Check the line endings in the service settings file and look for the switch's current or pre-rename name in an export with another setting.
- **Cause:** systemd treats a bare carriage return as a line ending. Bash accepts several assignments on one export line. A line-based edit could leave the switch enabled or remove a different setting.
- **Fix:** Replace bare carriage returns with ordinary line endings. Give each exported assignment its own export line, preserving each value. Save the switch again.
- **Fixed in:** `v2.204.0` (HB-1650).
- **Code:** `src/ops/tailnet.ts` — `settingsEditError`, `unsetEnvVar`, `writeEnvVar`. `src/api/machine/reachRoutes.ts` — `registerReachRoutes`.

### A guest loses password-only access after a settings request

- **Check:** Inspect the request to the guest switch. Its `on` field must be a JSON boolean.
- **Cause:** Earlier versions treated a missing or malformed value as Off.
- **Fix:** Send `true` or `false`. To restore an exemption, confirm the switch at the private address.
- **Fixed in:** `v2.209.0` (HB-1874). Invalid values return HTTP 400 and preserve the saved and running settings.
- **Code:** `src/api/machine/reachRoutes.ts`.
