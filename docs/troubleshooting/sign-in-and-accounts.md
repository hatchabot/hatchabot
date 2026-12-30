# Troubleshooting: Sign-in and accounts

Covers: signing in (shared password, family accounts, Google), second factors and passkeys, invitations and reset links, and switching how people sign in.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Sign-in and accounts

### Hatchabot refuses accounts mode because the database has an identity-mode owner

- **Symptom at startup:** `This database records an owner from identity mode. Switching from identity mode (Google sign-in or Identity Platform email/password) to accounts is not supported. Set HATCHABOT_AUTH=identity again, restore your original project and sign-in settings (HATCHABOT_GCP_PROJECT, HATCHABOT_IDENTITY_API_KEY and, if configured, HATCHABOT_GOOGLE_CLIENT_ID), and restart Hatchabot.`
- **Symptom in Settings:** `This database records an owner from identity mode. Switching from identity mode (Google sign-in or Identity Platform email/password) to accounts is not supported. You can keep using the shared password.`
- **Check:** look for the first message in `hatchabot logs` after setting `HATCHABOT_AUTH=accounts`, or the second when selecting **Turn on family accounts** on a shared-password install.
- **Cause:** the database names an identity account as the hand-over recipient or owner of the local machine, an undeleted agent, an AI source or a connection. Accounts mode cannot sign that person in.
- **Fix:** after a refused start, set `HATCHABOT_AUTH=identity` again. Restore the original Google Cloud project and Identity Platform web API key, and the OAuth client ID and owner email if configured. Restart and sign in with the original identity. After a refusal in Settings, the shared password keeps working and no restart is needed.
- **Fixed in:** `v2.204.0` (HB-1693)
- **Code:** `src/store/machineOwner.ts` — `assertAccountsModeSupported`, `IdentityOwnedDataError`. `src/index.ts` — `start`. `src/orchestrator/accounts/familyAccounts.ts` — `switchOn`.

### Turn on family accounts succeeds, but account #1 opens an empty fleet after restart

- **Check:** after signing in as account #1, the agents you used with the shared password are missing. In a read-only copy of the database, run `SELECT owner_id, state FROM agents`. The missing agents still belong to `dev-owner`. The former Google member's only row showing resource ownership is an agent in state `DELETED`.
- **Cause:** the hand-over counted that deleted agent as evidence that a previous owner had already taken the fleet. The same check skipped the hand-over again at sign-in.
- **Fix:** upgrade to the release with this fix and sign in as account #1. Its next authenticated request can claim the stand-in owner's agents. The deleted agent stays with its original owner for usage history.
- **Fixed in:** `v2.204.0` (HB-1693)
- **Code:** `src/store/store.ts` — `#adoptedAlready`, `adoptLocalOwnerData`, `pinFirstAccount`. `src/api/signIn/firstAccount.ts` — `firstAccountAdoption`.

### Hatchabot will not start: "Refusing to start: sign-in is off, and under Docker Desktop every agent can reach this process"
- **Check:** the install's `.env` has no `HATCHABOT_PASSWORD` and `HATCHABOT_AUTH` is `password` or unset, and the machine is a Mac (or runs Docker Desktop on Linux). `hatchabot logs` shows the line at start.
- **Cause:** with sign-in off every request is treated as the owner. On Docker Desktop, agents reach Hatchabot at `host.docker.internal`, which is this machine's loopback, so any agent could call its API with the owner's powers. Rootless Docker was refused already; Docker Desktop was not (HB-0238).
- **Fix:** turn sign-in on: `HATCHABOT_AUTH=accounts` in `.env` (the installer's default), or set a `HATCHABOT_PASSWORD`, then restart. A machine that is truly not Docker Desktop can say so with `HATCHABOT_DOCKER_DESKTOP=0`.
- **Fixed in:** `v2.175.0`
- **Code:** `src/api/signIn/auth.ts` — `noSignInRefusal`; `src/api/signIn/signInGuards.ts` — `loopbackIsRemote`; `src/index.ts`

### Password mode: requests to the app's address were served without the password
- **Check:** the install signs in with one shared password (`HATCHABOT_AUTH=password`) and runs a version before v2.152.1; the log shows requests whose path ends in `#/message` with no sign-in.
- **Cause:** the sign-in hooks exempted the agent-to-agent call by testing the raw URL, while the router stops at `#`: a hand-made request for `/v1/agents/<id>#/message` skipped the sign-in check and was served as `/v1/agents/<id>`, as the local owner, which in password mode is the owner. With accounts or Google sign-in the local owner owns nothing, so the same request found nothing.
- **Fix:** upgrade to v2.152.1 or later. If the address was reachable by others, change the password and the agents' sensitive settings (Telegram tokens, API keys) as a precaution.
- **Fixed in:** `v2.152.1`
- **Code:** `src/api/signIn/auth.ts` — `isAgentMessageRoute`; `src/api/routedPath.ts` — `routedPath`

### Google sign-in asks you to sign in again about every hour
- **Check:** the install uses `HATCHABOT_AUTH=identity`; it happens on a release before v2.98.0, or when you switch between addresses (LAN address, localhost, the public one).
- **Cause:** the session ended with Google's own token (about an hour). Each address also keeps its own cookie, so a different address always asks again.
- **Fix:** upgrade (sessions last 14 days, `HATCHABOT_SESSION_DAYS`), and always open Hatchabot at the same address, ideally `HATCHABOT_PUBLIC_URL`.
- **Fixed in:** `v2.98.0`
- **Code:** `src/api/signIn/auth.ts` — `sessionTtlMs`, `HATCHABOT_SESSION_DAYS`

### Google sign-in says "Your login could not be verified — try signing in again." just after a restart
- **Check:** the install uses `HATCHABOT_AUTH=identity`; it happened within a minute of the service starting (or of Google rotating its keys), while someone else, or another tab, was signing in too; trying again a moment later works.
- **Cause:** the first sign-in fetched Google's signing certificates, and the once-a-minute limit on that fetch sent every other sign-in arriving meanwhile straight to the still-empty cache, where it was refused.
- **Fix:** upgrade; sign-ins that arrive during the fetch wait for it (still one request to Google). On an older version, sign in again.
- **Fixed in:** `v2.162.0`
- **Code:** `src/api/signIn/identity.ts` — `IdentityVerifier`

### Google sign-in mode: a new email-and-password account says "Verify your email address, then sign in again", and no email came
- **Check:** the install uses `HATCHABOT_AUTH=identity`; the account was made with **Create account** (not the Google button); no email from the project's Identity Platform arrived, spam folder included.
- **Cause:** the server refuses an unverified email address (anyone could otherwise sign up as anyone), but before v2.162.0 the app never asked Identity Platform to send the verification email.
- **Fix:** upgrade; **Create account** now sends the link and says where it went, and signing in before it was opened offers **Send the link again**. Or sign in with the Google button, which arrives verified.
- **Fixed in:** `v2.162.0`
- **Code:** `web/app/signin.js` — `idSendVerification`, `idSignUp`; `src/api/signIn/identity.ts` — `principalFor`

### The sign-in screen says "This page is open over plain http from another device"
- **Check:** the address bar shows `http://` and a LAN address or name (not `localhost` or `127.0.0.1`).
- **Cause:** over plain http, what you sign in with (a password, or Google's sign-in token) and the session cookie it starts cross your network unencrypted, so anyone who can watch that network can copy the session. The sign-in still works; the notice says so.
- **Fix:** open Hatchabot at its https address (the setup guide's "Turn on HTTPS" step: the tailnet address), or on the machine itself at `http://localhost:8080`.
- **Fixed in:** `v2.169.0`
- **Code:** `web/app/signin.js` — `plainHttpFromAfar`, `showLogin`

### "Sign out" seemed to work, but the app is back, still signed in
- **Check:** the page said nothing and reloaded into the app; the service was restarting or the network dropped at that moment.
- **Cause:** the session cookie can only be ended by the server; before v2.162.0 a sign-out that never reached it was treated as done, and the reload found the cookie still valid.
- **Fix:** upgrade; such a sign-out now says "Not signed out … This browser is still signed in" and stays put, so Sign out can be pressed again. On an older version, press Sign out again once the app answers (or "Sign out on every device").
- **Fixed in:** `v2.162.0`
- **Code:** `web/app/signin.js` — `signOut`

### Creating the first account asks for a "setup code"
- **Check:** you are on the first-run page from another device than the Hatchabot machine, or under rootless Docker, or on Docker Desktop (a Mac: from `v2.169.0` even at `localhost`), or Docker has not answered since Hatchabot started (the next entry).
- **Cause:** by design: before any account exists, only someone on the machine itself, or holding the code printed at start-up, may create the owner account. Under rootless Docker and Docker Desktop an agent's request reaches Hatchabot from the machine's own loopback, so loopback is not proof of being on the machine there, and the code is asked of everyone (before `v2.169.0` a prompt-injected agent on a Mac could create the owner account in that window).
- **Fix:** use the link the installer printed (it carries the code after `#setup=`), or find "first-run setup code" in the server log (`data/server.log` on a Mac), or follow the CLI stop, create and restart commands shown on the sign-in page.
- **Fixed in:** `v2.169.0` (Docker Desktop asks for the code too)
- **Code:** `src/index.ts` — `first-run setup code`; `src/api/signIn/accountsAuth.ts` — `onThisMachine`; `src/api/signIn/signInGuards.ts` — `loopbackIsRemote`; `src/ops/opsServer.ts` — `dockerDesktop`; `scripts/first-run-link.sh` — `setup=`

### Until Docker answers, the first account asks for the setup code even at localhost, and a start with sign-in off waits for it
- **Symptom:** the first-run page asks for the setup code on the Hatchabot machine itself, and the service log has `signin.loopback_waiting` ("Docker has not answered: until it does, nobody on this machine's loopback counts as being on the machine", with the docker client's words as `error`). With sign-in off, Hatchabot does not open its port at all: the same line, with `holding: true` ("Hatchabot waits for Docker to answer before it starts"), and nothing after it until Docker answers.
- **Check:** `docker info --format '{{.ServerVersion}}'`, run as Hatchabot's user, prints no version: Docker is not started yet (Docker Desktop on Linux opened after Hatchabot, a daemon still starting at boot), or the service cannot run the docker client (since HB-1721 the `error` then says "the docker client could not be run": see "Making a Hatchabot agent says "Hatchabot's service cannot find the docker command"" in docs/troubleshooting/the-hatchabot-agent.md). A docker client before 28.1 exits 0 even then, with the connection error on stderr, so look at what it prints, not at its exit code. Once Docker answers, the log has `signin.loopback_known` within ten seconds, saying what it is (`rootless`, `desktop`, and `remote`: whether loopback is still not this machine).
- **Cause:** under rootless Docker and Docker Desktop an agent's request reaches Hatchabot from this machine's loopback, so loopback is proof of being on the machine only where Docker says it is neither. Before HB-1720 Hatchabot asked once, at the start, and read a Docker that had not answered as neither for the whole run: on Linux with Docker Desktop started after Hatchabot, an agent's request at host.docker.internal counted as typed on the machine, and could create the owner account without the setup code; with sign-in off, Hatchabot started anyway, and every such request was the owner. A docker client before 28.1 hid it best: it exits 0 when the daemon is down, which was read as an answer. Now only an answer that names the daemon's version counts, loopback is not this machine until Docker has given one, and Docker is asked again after 1 s, then twice as long each time, up to 10 s apart, until it answers or Hatchabot stops. With sign-in off, Hatchabot waits for that before it marks, resumes or serves anything.
- **Fix:** start Docker; Hatchabot goes on by itself once it answers. Meanwhile, with sign-in on, use the setup code (the installer's link, or "first-run setup code" in the server log), or follow the CLI stop, create and restart commands shown on the sign-in page. A machine that should not wait for Docker says what it is in `.env`, with both settings: `HATCHABOT_DOCKER_ROOTLESS=0` and `HATCHABOT_DOCKER_DESKTOP=0` (or `1` for the one it is). One alone still waits for Docker to answer the other, except `HATCHABOT_DOCKER_ROOTLESS=1` (while `HATCHABOT_CONTAINERS_ON_LOOPBACK` is unset or `1`; at anything else Docker is still asked whether it is Docker Desktop, the only answer that then makes loopback remote), `HATCHABOT_CONTAINERS_ON_LOOPBACK=1` or `HATCHABOT_DOCKER_DESKTOP=1`, with which loopback is never this machine and nothing waits (with sign-in off, Hatchabot then refuses to start, as before: turn sign-in on, `HATCHABOT_AUTH=accounts`). Before HB-1725, `HATCHABOT_DOCKER_ROOTLESS=1` alone still waited for Docker to say whether it was Docker Desktop, and with sign-in off was refused only once Docker answered: upgrade, or set `HATCHABOT_DOCKER_DESKTOP=0` beside it.
- **Fixed in:** `v2.204.0` (HB-1720); `HATCHABOT_DOCKER_ROOTLESS=1` alone waits for nothing: `v2.205.0` (HB-1725)
- **Code:** `src/providers/daemonKind.ts` — `daemonKind`, `DAEMON_KIND_FORMAT`; `src/providers/localDockerProvider.ts` — `loopbackPeers`; `src/api/signIn/signInGuards.ts` — `loopbackTrust`, `rootlessSaid`, `readUntilKnown`, `settled`; `src/util/backoffWait.ts` — `waitWithBackoff`; `src/index.ts` — `finishStartup`; `src/api/signIn/auth.ts` — `noSignInRefusal`

### After Docker Desktop was opened on Linux, new agents run under it and reach Hatchabot as if typed on the machine
- **Symptom:** on Linux with Docker Engine, Docker Desktop was opened after Hatchabot started (or someone ran `docker context use`). Agents started or rebuilt since then run in Docker Desktop (`docker --context desktop-linux ps` lists them, `docker --context default ps` does not), and a request from one of them at `host.docker.internal` reached Hatchabot from 127.0.0.1 and counted as typed on the machine: with no account yet it could create the owner account without the setup code, and with sign-in off it was the owner.
- **Check:** as Hatchabot's user, `docker context ls` stars a context other than the one Hatchabot started on. Since the fix the service log says at each start which one it took: `docker.context_pinned` with its `context`, or `docker.context_unpinned` with the docker client's words as `error` when the client named none (then the calls follow whichever context is current, as before).
- **Cause:** the docker client picks its daemon at each call: `-H`, then `DOCKER_HOST`, then `DOCKER_CONTEXT`, then the current context its config (`~/.docker/config.json`) names, which `docker context use` rewrites, and Docker Desktop on Linux too when it opens (`desktop-linux`). Hatchabot set neither, asked Docker once what it is (rootless, Docker Desktop: whether a request from loopback is someone at the machine) and kept the answer, while every later call went to whichever daemon the config named by then. Docker Desktop's containers reach this machine's loopback through its forwarder, so an agent started there came from 127.0.0.1 to a Hatchabot that still took loopback for the machine.
- **Fix:** upgrade. The start now names the current context (no daemon is asked for that) and pins it as `DOCKER_CONTEXT` for every docker call it makes, its backup, drill and image-build scripts' too; a `DOCKER_HOST` or `DOCKER_CONTEXT` already set for the service (in `.env`) is used as it is, and a runner is reached as before. Opening Docker Desktop afterwards changes nothing for Hatchabot, and since HB-1732 nor does a restart: each start takes the context the previous one wrote down (below) while the docker client still has it, and the service log names both when the current one differs (`docker.context_kept`). To move Hatchabot to the other Docker on purpose, set `DOCKER_CONTEXT` in `.env` (`default` for Docker Engine, `desktop-linux` for Docker Desktop), then restart it (`systemctl --user restart hatchabot`); its agents' containers and volumes stay on the daemon they were made on. A Hatchabot on Docker Desktop has no Docker once Docker Desktop is quit ("Docker did not answer on the docker context "desktop-linux", …"): open it again, or set `DOCKER_CONTEXT=default` in `.env` and restart. Its commands follow the pin too (HB-1728): the start writes the context it pinned beside its database (`<database>.docker-context`), and the nightly backup (its own timer), `hatchabot doctor`, `hatchabot upgrade-image` and `scripts/uninstall.sh` take it from there unless `DOCKER_HOST` or `DOCKER_CONTEXT` is set. A start whose client named no context pins the one it names when Docker is next asked what it is, before that read (and drops an answer read while none was held, once the client names one, for a read on the context pinned), so the answer it judges is that context's daemon's. On a release before the fix: `docker context use default`, restart Hatchabot, and look at what was made in Docker Desktop meanwhile.
- **Fixed in:** `v2.204.0` (HB-1724; its commands and a late pin, HB-1728; a restart stays on the recorded context, HB-1732)
- **Code:** `src/providers/dockerContext.ts` — `pinDockerContext`, `CURRENT_CONTEXT_ARGS`, `recordedContext`, `serviceContextEnv`; `src/index.ts` — `startOnDatabase`; `src/config/liveSettings.ts` — `serviceEnvironment`; `scripts/service-env.sh` — `service_docker_context`

### Sign-in refuses after several wrong passwords
- **Check:** the sign-in answers "Too many failed attempts — try again later." (HTTP 429).
- **Cause:** the sign-in throttle: 10 failures per 15 minutes per address (`HATCHABOT_LOGIN_FAILS_PER_WINDOW`). Before v2.97.1, ten wrong guesses in password mode could lock out everyone.
- **Fix:** wait 15 minutes; a forgotten password is reset as in the next entry.
- **Fixed in:** `v2.97.1`
- **Code:** `src/api/signIn/auth.ts` — `HATCHABOT_LOGIN_FAILS_PER_WINDOW`, `FAIL_WINDOW_MS`

### An invitation or reset link says "Too many attempts — try again later."
- **Check:** the link's page answers 429 after several links that had been used or had expired were opened from the same address.
- **Cause:** from `v2.169.0` the link lookup (`GET /v1/local-accounts/claim`) counts misses like sign-in does (10 per 15 minutes per address), so codes cannot be guessed at speed. It is the links' own count: the password form is not locked by it.
- **Fix:** wait 15 minutes, then open the newest link; ask for a new one if it has expired.
- **Fixed in:** `v2.169.0`
- **Code:** `src/api/signIn/accountsAuth.ts` — `registerAccountRoutes`; `src/api/signIn/auth.ts` — `throttleKeys`

### An invitation or reset link opens somebody else's Hatchabot, or nothing about a password comes up
- **Check:** open the link in a private window. The form to choose a password comes up there, so the link is good, and someone is signed in in the ordinary window.
- **Cause:** the form is on the sign-in screen. In a browser where someone was signed in, on a shared computer for example, that screen did not come up: the app opened as them and said nothing about the link.
- **Fix:** sign out in that browser (the round button at the top → Sign out) and open the link again, or use a private window. From this release on, the page says whom the link is for and asks whether to sign out and use it; a link that was used already is said to be so.
- **Fixed in:** `v2.212.0` (HB-2153).
- **Code:** `web/app/signin.js` — `claimWhileSignedIn`, `loadClaim`; `scripts/ui/sign-in-and-accounts.js` — `claimLinkWhereSomeoneIsSignedIn`

### The owner is locked out of the app
- **Check:** "Forgot password?" is unavailable (no Telegram linked) and the recovery code is lost.
- **Cause:** a forgotten password with no other way back.
- **Fix:** on the machine: `hatchabot accounts reset-password <username>` (it prompts). Before v2.38.0 this command could not find the database on installs that keep data outside the checkout.
- **Fixed in:** `v2.38.0`
- **Code:** `src/cli.ts` — `reset-password`

### The CLI says "login failed (401) — check HATCHABOT_PASSWORD"
- **Check:** the install runs family accounts (`HATCHABOT_AUTH=accounts`), so there is no shared password.
- **Cause:** a stale password (from an older install or a copied laptop) was sent instead of a token.
- **Fix:** `hatchabot login` once (or Settings → Security → New token, then paste it). Newer releases say exactly that.
- **Fixed in:** `v2.33.3`
- **Code:** `src/cli.ts` — `uses per-person accounts`

### `hatchabot login --email` says "this server uses a shared password", though everyone has an account
- **Check:** the install runs family accounts (`HATCHABOT_AUTH=accounts`).
- **Cause:** only an install people sign in to with Google takes an email and password from the command line, and the refusal had one text for both of the others.
- **Fix:** `hatchabot login`, without `--email`, and paste a token from ⚙ Settings → Security → New token. There is no shared password to set. Newer releases say exactly that.
- **Fixed in:** `v2.212.0` (HB-2149).
- **Code:** `src/cli.ts` — `doLogin`

### Two accounts both have owner rights after first-run setup
- **Check:** Settings → You (or `GET /v1/local-accounts`) lists more than one host owner, all created within seconds of each other on a fresh install.
- **Cause:** before v2.153.0, two first-account requests sent at the same moment both passed the "no accounts yet" check while their passwords were being hashed, and both became host owners.
- **Fix:** upgrade. Then, as the owner you mean to keep, remove the extra account under Settings → You, and check the security record for what it did.
- **Fixed in:** `v2.153.0`
- **Code:** `src/api/signIn/accountsAuth.ts` — `'/v1/local-accounts/bootstrap'`

### A recovery code reset the password twice, or the password you just chose does not work
- **Check:** two "account.recovered_with_code" log lines for one account at nearly the same time, or two pages each showed a new recovery code.
- **Cause:** before v2.153.0, the code was spent in a separate step after the new password was stored, so two requests with the same code could both succeed; the later one's password and recovery code won.
- **Fix:** upgrade. Then sign in with the password from the page that answered last (or use the newest recovery code shown), and make a new recovery code under "Your account".
- **Fixed in:** `v2.153.0`
- **Code:** `src/api/signIn/accountsAuth.ts` — `'/v1/local-accounts/recover-with-code'`; `src/store/accountStore.ts` — `recoverLocalAccount`

### A password reset did not hold: the password chosen with the old one works instead, or "Your password was changed while this was being checked"
- **Check:** the owner reset someone's password (in the app or with `hatchabot accounts reset-password`) while that person was changing it, or making a recovery code, with the old one; the security record and log show both at nearly the same time.
- **Cause:** before v2.162.0 the change checked the old password, then stored the new one without looking again: a reset made during the check was overwritten, so whoever held the old password kept the account (and could mint a recovery code).
- **Fix:** upgrade; a change or a new recovery code is stored only while the password that was checked is still the account's, and otherwise answers "Your password was changed while this was being checked". On an older version, reset the password again and make the person a new recovery code.
- **Fixed in:** `v2.162.0`
- **Code:** `src/api/signIn/accountsAuth.ts` — `PASSWORD_CHANGED_MEANWHILE`; `src/store/accountStore.ts` — `setLocalAccountPassword`, `setLocalAccountRecovery`

### A second factor nobody recognises on a member's account, or their password stopped working, with public access on
- **Check:** Settings → Security record shows `second_factor.added` for an account with no factor before it, after a password change or recovery the person did not make; the service log shows `account.recovery_code_created` for that account shortly before it.
- **Cause:** before v2.172.2, someone holding only a member's password could make a recovery code at the public address, use it, and add their own authenticator, because a recovery code counts as proof sent out of band. Accounts with owner rights, and accounts that already had a factor, could not be taken this way.
- **Fix:** upgrade. If it happened: as the owner, at the private address, run `hatchabot second-factor reset <user>` and send the person a reset link. A code made before the upgrade stays good until it is used or replaced, so have anyone with no factor who may have lost their password make a new one, which replaces the old.
- **Fixed in:** `v2.172.2`
- **Code:** `src/api/publicRoutes.ts` — `me\/recovery-code`; `src/api/publicAccess.ts` — `FIRST_FACTOR_PROOF`

### After a second-factor reset, an old sign-in at the public address works again without the new factor
- **Check:** after the owner reset someone's factors (`hatchabot second-factor reset <user>`) and that person added a new one, a browser or copied cookie signed in before the reset reaches the public address, or opens a console there, without being asked for the new factor.
- **Cause:** before v2.153.0, the public pass's "second factor given" mark was not tied to the person's set of factors; resetting closed open consoles but the mark counted again once any factor existed.
- **Fix:** upgrade. Passes now carry a factor generation that a reset, a removed factor or a replaced authenticator app moves on, so older proofs ask for the new factor. On an older version, "Sign out on every device" for that person ends the old sign-ins.
- **Fixed in:** `v2.153.0`
- **Code:** `src/api/publicAccess.ts` — `factorAt`, `secondFactorsChanged`; `src/store/store.ts` — `bumpSecondFactorGeneration`

### "That took too long. Start adding the passkey again." or "That passkey did not verify" with Hatchabot open in two tabs
- **Check:** another tab (or window) asked for a passkey, to add one or to sign in, after this one did.
- **Cause:** each person had one pending passkey challenge of each kind, so the second tab's request replaced the first tab's.
- **Fix:** upgrade; each tab's passkey request now stands on its own (up to five at once). On an older version, finish in the tab that asked last, or start again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/accounts/secondFactors.ts` — `issue`, `take`; `src/api/signIn/webauthn.ts` — `clientDataChallenge`

### A passkey was added after the owner reset that person's second factors
- **Check:** the security record shows `second_factor.reset` for them, then `second_factor.added` (passkey) within a few minutes, without them signing in again.
- **Cause:** a passkey enrolment started before the reset kept its challenge and could finish after it.
- **Fix:** upgrade; a reset (or a removed factor) voids every passkey request begun before it. Reset them again if the passkey is not theirs.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/signIn/secondFactor.ts` — `'/v1/second-factor/reset/:id'`; `src/orchestrator/accounts/secondFactors.ts` — `forgetCeremonies`

### An authenticator app was added after a factor was removed or a password reset ("Your password or second factors changed while this was being checked")
- **Check:** the security record shows `second_factor.added` (totp) after a `second_factor.removed` or a password reset; or adding one now says "Your password or second factors changed while this was being checked", or confirming one says "This setup was cancelled" right after a factor was removed.
- **Cause:** an authenticator app shown before a factor was removed could still be confirmed after it, and a password checked while it was being reset (or the person's factors reset) still counted.
- **Fix:** upgrade. Remove any factor you did not add; then add the app again: start over from **Add an authenticator app**, and sign in again first if your password was reset.
- **Fixed in:** `v2.171.0`
- **Code:** `src/api/signIn/secondFactor.ts` — `proveManage`; `src/orchestrator/accounts/secondFactors.ts` — `forgetCeremonies`, `startApp`

### "This setup was cancelled" with the Add an authenticator app box still open
- **Check:** Settings → You, with **Add an authenticator app** open: a factor was removed (here or in another tab) or reset by the owner, and the box stayed on the page. A code typed there is refused with "This setup was cancelled", or an older message telling you to close a box that has no close button.
- **Cause:** removing or resetting a factor cancels an app still being added, on the server, but the page kept its box open and its QR code on show.
- **Fix:** upgrade; the box closes when a factor is removed and when the server says the setup was cancelled. On an older version press **Add an authenticator app** again: it starts over, and any new QR code replaces the old one in the box. A code from the old QR code will not work: remove that entry from the app and scan the new one.
- **Fixed in:** `v2.172.0`
- **Code:** `web/app/signin.js` — `sfCloseTotp`, `sfRemove`, `sfConfirmTotp`; `src/api/signIn/secondFactor.ts` — `'/v1/second-factor/totp/confirm'`

### Public access is on, but the owner has no second factor left
- **Check:** Settings → You lists no passkey or authenticator app for an owner, public access is on, and the security record shows two `second_factor.removed` entries for them seconds apart.
- **Cause:** before v2.162.0, removing a factor checked "is another one left?" before the password check, not after it: two removals sent at once each saw the other factor, and both went through.
- **Fix:** upgrade; the check is made again after the password, with nothing in between it and the removal, so the second request is refused. On an older version, add a factor again at the private address (or turn public access off until you do).
- **Fixed in:** `v2.162.0`
- **Code:** `src/api/signIn/secondFactor.ts` — `lastOne`, `'/v1/second-factor/:id'`

### "Make new backup codes" failed, and now neither the old codes nor any new ones work
- **Check:** the request failed (a full disk, say) and Settings → You shows fewer than 10 backup codes, or none of your saved codes is accepted.
- **Cause:** the old codes were deleted before the new ones were stored, one at a time; a failure part-way left only some new codes, which were never shown.
- **Fix:** upgrade; the new set now replaces the old in one step, so a failure keeps your saved codes. On an older version, free the disk and make new codes again (your authenticator app or passkey proves it is you).
- **Fixed in:** `v2.160.0`
- **Code:** `src/store/accountStore.ts` — `replaceBackupCodes`; `src/api/signIn/secondFactor.ts` — `newBackupCodes`

### The service log shows an invitation code in a `/v1/agents/<id>/invites/<code>/knock-window` line
- **Check:** `journalctl --user -u hatchabot | grep knock-window` shows the code in full.
- **Cause:** the request log masked the code only in `/join/<code>` and `/v1/invites/<code>`, not on the nested route Copy or Share on an invite calls.
- **Fix:** upgrade; any path segment after `/invites/` is masked. An invite whose code reached a log you share can be removed and made again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/requestLog.ts` — `redactUrlForLog`

### A `request.foreign_refused` log line shows an invitation code
- **Check:** `journalctl --user -u hatchabot | grep foreign_refused` shows a `path` with a code after `/invites/` or `/join/`.
- **Cause:** a request another site's page sent was refused (correctly), but the line saying so logged its path unmasked, unlike the request log.
- **Fix:** upgrade; the refusal is logged with the code masked. An invite whose code reached a log you share can be removed and made again.
- **Fixed in:** `v2.162.0`
- **Code:** `src/api/requestOrigin.ts` — `registerOriginCheck`; `src/api/requestLog.ts` — `redactUrlForLog`

### `hatchabot login` says "(chmod 600)", but `~/.config/hatchabot/env` is readable by other users
- **Check:** `ls -l ~/.config/hatchabot/env` shows `-rw-r--r--` after a `hatchabot login`.
- **Cause:** the file existed before with wider permissions (made by hand, or copied), and the login only set 0600 on a file it created; the token was written into the readable file.
- **Fix:** `chmod 600 ~/.config/hatchabot/env`, and make a new token (⚙ Settings → Security) if others share the machine. From v2.160.0 every write leaves the file 0600.
- **Fixed in:** `v2.160.0`
- **Code:** `src/cli.ts` — `writeConfigValue`

### After `HATCHABOT_URL=… hatchabot login`, other commands go to another server, or say the token was minted for another one
- **Check:** `~/.config/hatchabot/env` has a `HATCHABOT_URL=` line naming another server than the one you signed in to, and the login was made with `HATCHABOT_URL` set rather than `--url`.
- **Cause:** login saved the server only when it came from `--url`. Signed in through `HATCHABOT_URL`, the new token was saved beside the old server's address, and later commands sent it there.
- **Fix:** upgrade, then log in again the same way: the server and its token are saved together. On an older release, use `--url`. If the token may have gone to a server that is not yours, revoke it (⚙ Settings → Security) and make a new one.
- **Fixed in:** `v2.178.0`
- **Code:** `src/cli.ts` — `doLogin`, `writeConfigValues`

### `hatchabot login --email` says "signed in as …", but commands still act as the account used before
- **Check:** `~/.config/hatchabot/env` holds both `HATCHABOT_TOKEN=` (or the old spelling, `AGENTCLAW_TOKEN=`) and `HATCHABOT_REFRESH_TOKEN=`, or `HATCHABOT_TOKEN` is set in your shell.
- **Cause:** a saved access token is used before an email sign-in, and the email sign-in left the old token in place. A line in the old spelling is read as the same setting, and a sign-in took out only the new spelling.
- **Fix:** upgrade, then sign in again: each login keeps only its own credential, in either spelling. On an older release, take the `HATCHABOT_TOKEN=` and `AGENTCLAW_TOKEN=` lines out of the file. A `HATCHABOT_TOKEN` in your shell still comes first (login now says so, for an email sign-in and for `--token` with another token): unset it.
- **Fixed in:** `v2.178.0`
- **Code:** `src/cli.ts` — `doLogin`, `envTokenNote`

### After a sign-in on a shared browser, Settings → AI shows an API key the last person typed, or the plan box their text
- **Check:** one person's session ended on that page (the sign-in screen appeared by itself) and another account signed in without the page being reloaded. **Add another AI source** still held a key, token or name the first person typed and did not add, or **Plan an agent…** on the home screen held their text.
- **Cause:** the sign-in cleared dialogs, report text and unsaved source edits, but not these boxes. An unsaved key is a credential: pressing **Add source** would have saved it as the new person's source.
- **Fix:** upgrade: when another account signs in, the add-a-source form (key, token, name and models) and the plan box are emptied, and the page loads again (see "Another account signed in on a shared browser…" below). A setup token that was added is now cleared from its box too, as an API key already was. On an older release, reload the page before handing it over.
- **Fixed in:** `v2.174.0`
- **Code:** `web/app/signin.js` — `pageClearLast`; `web/app/sources.js` — `addAiProfile`

### Backup codes or a recovery code closed before you saved them, after the sign-in screen appeared by itself
- **Check:** the codes (or the recovery code) were on the screen when the session ended, you signed back in as yourself on the same page without reloading it, and they were gone. Settings → You shows the codes were made (fewer left than you saved, or a recovery code dated today you never saw).
- **Cause:** a sign-in closes what the last person had open. When the page had never read who you were, or could not read it at that sign-in, it could not tell you were the same person, and closed your codes with the rest. Until then they also stayed on the screen, dimmed, under the sign-in.
- **Fix:** upgrade: codes open when the session ends leave the screen, and wait with whose they are (the server now says so with them). Sign in again as yourself and they are back, until you tick that you have saved them; if who you are cannot be read yet, they come back at the first read that works. Another account never sees them, and codes shown with no owner are given back to nobody. A click outside the codes, or Esc, no longer closes them before you tick that you have saved them. Codes that answer after the session ended wait behind the sign-in for their person too, and the recovery code made by **Turn on family accounts** is shown to the owner making the switch. On any release, codes you did not save can be replaced: **Make new backup codes**, or make a new recovery code, in Settings → You.
- **Fixed in:** `v2.174.0`
- **Code:** `web/app/signin.js` — `showBackupCodes`, `showRecoveryCode`, `pageSecretShown`, `pageSecretNotHere`, `pageSecretLater`, `pageSecretsPutAway`, `pageSecretsBack`, `pageClearLast`; `src/api/signIn/secondFactor.ts`; `src/api/signIn/accountsAuth.ts`; `src/orchestrator/accounts/familyAccounts.ts` (the switch's recovery code, with `ownerId`)

### Another account signed in on a shared browser, and a form still held the last person's text
- **Check:** one person's session ended on that page, or another tab signed in as someone else, and the page was not reloaded. A form such as the new-agent or task form still held what the first person typed, or a list was theirs until the next refresh.
- **Cause:** a sign-in cleared what the page knew to clear (dialogs, chat drafts, report text, the add-a-source form), but the page keeps more for a person than that, and none of the rest was reset.
- **Fix:** upgrade: when the page reads that another account than the one it showed is signed in, it loads again. It waits while a second-factor step is under way, so nothing that must be seen is lost: a sign-in finishing and the recovery code it shows, the second-factor prompt and the request it was for, an authenticator app or a passkey being added, a request for new codes, and backup codes or a recovery code on the screen. It reloads once that step ends. New codes that answer after the switch belong to the last account and are not shown to the new one (it says so; make new ones in Settings → You). The same account signing back in, or a first sign-in on a fresh page, does not reload. Another tab's switch is noticed when this tab is shown again, or at its next refresh. Until the reload, every password box and free-text form is emptied. On an older release, reload the page before handing it over.
- **Fixed in:** `v2.174.0`
- **Code:** `web/app/signin.js` — `sfDone`, `pagePersonIs`, `pageReloadWhenQuiet`, `pageSecondFactorBusy`, `pageHold`, `pageSigningIn`, `pageSignedIn`, `pageClearLast`

### The second-factor prompt went away after a click beside it, and nothing asks for it again
- **Check:** at the public address, the "Confirm it is you" or "One more step" box closed on a click outside it or Esc, and since then a sensitive change (or the whole page) waits with no prompt.
- **Cause:** a click outside closed the prompt without answering it, and every later request waited on that same unanswered prompt without showing it.
- **Fix:** upgrade: the prompt closes only by **Continue**, a passkey or **Cancel**, and it comes back if it is ever off the screen while a request waits on it. A prompt belongs to the session and the person it was raised for: when that session ends, when the page reads that someone else is signed in, or when the factor given turns out to be another account's (signed in in another tab or window meanwhile), the request waiting on it is answered "The second factor was not given." and is not sent, so nothing one person asked for is sent again under the next person's sign-in. On an older release, reload the page.
- **Fixed in:** `v2.174.0`
- **Code:** `web/app/signin.js` — `askSecondFactor`, `sfDone`, `sfCancel`, `sfDrop`, `pageSessionEnded`, `pagePersonIs`

### A member's Settings shows forms that only answer "Only the account that set up this machine can do that"
- **Check:** you are signed in with an account that does not own the machine (Settings → You has no host owner chip), and the refusal came from Voice & media key, Fleet search key, Add a runner, the "Every bot this server has a token for" drawer or the Default box on a source.
- **Cause:** those forms were drawn for everyone, and the server refuses them for anyone but the owner, as it should.
- **Fix:** nothing to repair: ask the machine's owner. Upgrade and they are hidden from other accounts.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/signin.js` — `paintMachineOwnerOnly`; `web/app/sources.js` — `renderAiList`

### A request with a damaged session cookie answered 500 instead of asking to sign in
- **Check:** the service log shows `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH` ("Input buffers must have the same byte length") for a request whose session cookie (or public-address pass) ends in something other than 64 plain hex characters, such as accented letters.
- **Cause:** the cookie's signature was compared by its number of characters, then byte for byte; a signature of 64 characters that are more than 64 bytes made the comparison throw. Every sign-in mode (password, accounts, Google) and the public-address pass read it that way. Nothing was let in.
- **Fix:** none needed: sign in again, or clear the site's cookies. Since the fix, such a cookie is read as no sign-in (401).
- **Fixed in:** `v2.178.0`
- **Code:** `src/util/safeEqual.ts` — `safeEqual`; `src/api/signIn/accountsAuth.ts` — `sessionAccount`; `src/api/signIn/auth.ts` — `validSession`, `readSession`; `src/api/publicAccess.ts` — `decodePass`

### A new recovery code showed an earlier code's words, such as "You are back in"
- **Check:** in one visit to the page, a recovery code was shown with words of its own (after signing in with a recovery code, "You are back in…", or on turning on family accounts), and a new code made after it in Settings → You showed those same words above it.
- **Cause:** a code shown with no words of its own left the last code's words in place.
- **Fix:** nothing is wrong with the new code: it is the one to keep, and only the words above it were the earlier code's. Upgrade, and a code with no words of its own shows the dialog's own. On an older release, reload the page before making a new code.
- **Fixed in:** —
- **Code:** `web/app/signin.js` — `showRecoveryCode`, `RECOVERY_LEDE`

### Rejoining through a new invitation revives a former administrator role
- **Check:** revoke an administrator or owner membership, then admit that account through a new ordinary-user invitation. Its restored membership must have the role granted by that invitation.
- **Cause:** reactivation retained the revoked membership's former role instead of applying ordinary member access.
- **Fix:** explicitly restore re-admitted memberships as users, consistent with the invitation and other re-admission paths.
- **Fixed in:** `v2.188.1`
- **Code:** `src/store/store.ts` — `reactivateMembership`

### Signed in with a password account named with my email, I don't see the agents of my Google sign-in (or the other way round)
- **Check:** the install has Google sign-in and password accounts; the password account's username is the same email as the Google account.
- **Cause:** they are two accounts. Hatchabot never joins a Google sign-in and a password account by their address: each has its own agents, AI sources, settings and memberships.
- **Fix:** nothing is wrong. Sign in the way that owns what you want to see. To give the other account an agent, share it with that account (Sharing → Members → **Share with someone on this Hatchabot…**, where each person is marked Google or password), or send that account a copy with **📨 Send to someone here**.
- **Fixed in:** —
- **Code:** `src/store/store.ts` — `identityOwnerForEmail`, `listSignInAccounts`

### Settings says "invitation not accepted yet" for someone who has used Hatchabot for months, and "Send a reset link" is gone
- **Check:** in Settings, under "Accounts on this machine", the row has the chip and **Copy invitation**, with no agent count. They or the owner asked for a reset link recently, and it was not used. The link copied may say it has expired.
- **Cause:** the roster called any code on the row an invitation, and an expired code stays on the row. A reset link is a code too, as is an invitation never claimed past its 48 hours.
- **Fix:** upgrade. Their password was never affected. A member with a password keeps the agent count and **Send a reset link**, and an expired invitation says so, with **Send a new invitation**. Without upgrading: `hatchabot accounts reset-password <username>` on the machine.
- **Fixed in:** `v2.173.0`
- **Code:** `src/api/signIn/accountsAuth.ts` — `'/v1/local-accounts'`, `'/v1/local-accounts/:id/reset-link'`; `web/app/signin.js` — `loadAccounts`, `sendResetLink`, `copyAccountInvite`

### Turning on family accounts answers "An account already exists — restart to finish switching", and restarting changes nothing
- **Check:** the app still asks for the shared password after a restart, and `.env` has no `HATCHABOT_AUTH=accounts`. The service stopped, or the machine lost power, during the switch. The recovery code was never shown.
- **Cause:** the switch makes the account first and writes `.env` second. A crash between the two left an account that nothing finished, and every try was refused because an account existed.
- **Fix:** upgrade, then press **Turn on family accounts** again: an account nobody has used is replaced, the switch finishes, and a new recovery code is shown. An account that has been used, or was made with `hatchabot accounts create`, is kept and the answer says how to use it: set `HATCHABOT_AUTH=accounts` in `.env` and restart. The same hand fix works without upgrading; make a recovery code afterwards in Settings.
- **Fixed in:** `v2.173.0`
- **Code:** `src/api/signIn/accountsRoutes.ts` — `'/v1/auth/family-accounts'`; `src/orchestrator/accounts/familyAccounts.ts` — `halfMadeFamilyAccount`; `src/store/store.ts` — `localAccountNeverUsed`

### After turning on accounts, "Only bots I parked" is off again, problem report drafts are gone, or budget and spending alerts stopped
- **Check:** the install went from the shared password to accounts. The owner's agents moved to the new account, but Settings → Messaging shows **Only bots I parked** off though it was on, Report a problem lists none of the earlier drafts, and an agent's budget or "Tell me every $X" alert no longer sends its message.
- **Cause:** the first account takes over what the shared-password owner had, from a list of tables kept by hand. The newer ones were missing from it: preferences, problem reports, budgets, spending alerts, usage warnings and a few more stayed with the old owner.
- **Fix:** upgrade before turning on accounts: every column that names the owner is moved, and a test checks the list against the database. On an install already switched, set the preference again and set each budget or alert again (that saves it under your account); old drafts can be written again.
- **Fixed in:** `v2.178.0`
- **Code:** `src/store/store.ts` — `adoptLocalOwnerData`, `OWNER_COLUMNS`

### After turning on accounts, the owner's first sign-in shows no agents until the service restarts
- **Check:** the service log has "could not hand this installation's data to the first signed-in account" (from v2.178.0), or, on an older release, the agents came back only after a restart.
- **Cause:** identity browser-cookie requests also skipped the authenticated-account hook, so a failed attempt made at sign-in never retried on normal page requests. Earlier, handing the old owner's agents to the first account failed once (a busy or damaged database), and the process never tried again: it had marked the hand-over done before trying.
- **Fix:** upgrade: a failed hand-over is tried again on a later request from the same account, after 30 seconds, then 1 minute, 2 minutes and so on, up to an hour between tries. The first failure is logged as an error, the rest as warnings. If it keeps failing, check the disk has room (`df -h`), read the error in the log, then restart the service (`./scripts/restart.sh`). On an older release, restart the service.
  - Only the account that tried first gets it, even after a restart, so a member who signs in meanwhile does not. In accounts mode only the machine's owner (account #1) can be that account, and what a member made before the owner signed in (an AI source, an agent) does not stop it. Nothing is held on an install that handed its data over long ago. It runs while the old owner has anything it moves, not only an agent, source or machine: with its agents deleted, its Google connections, spare pool bots, peers and settings still go to that account. Personal command-line tokens end at handover.
  - Once everything is handed over, nothing more goes to anyone: an agent a leftover `dev-owner` command-line token makes later stays where it is. A "This machine" host made again at start goes to the install's owner: the host owner with accounts; with Google sign-in, the recorded owner or the verified address configured in `HATCHABOT_OWNER_EMAIL`. Asset age no longer selects an owner.
  - What you make between tries does not block it: a class with the same name as one of yours comes over as "Name (2)", with its agents. A Google connection to the same account keeps yours (the newer consent), and the old one's agents move to it. They still hold the old sign-in, so its health view says to attach them again: Disconnect and attach each one. One the old connection was never delivered to stays "never delivered". A day's usage or security snapshot you already have stays yours.
  - An old agent with the same name as one of yours stays behind, with its budget, members and the rest. An AI source, machine or Google connection that only such agents use stays with them; one that any agent of yours uses is yours. The log says "some of this installation's agents stayed with the old owner". Rename or delete yours, then restart the service.
  - The log says "this installation's data is held for the account that signed in first" when another account (not a member) signs in. That account takes it at its next sign-in. When the log says that account no longer exists, release the hold, then restart the service: `sqlite3 data/hatchabot.sqlite "DELETE FROM first_account"` (or the database `HATCHABOT_DB` names). A member's sign-in logs nothing.
- **Fixed in:** `v2.178.0` for the retry latch; browser-cookie retries are fixed in `v2.185.1` (HB-0548, HB-0625).
- **Code:** `src/api/signIn/firstAccount.ts` — `firstAccountAdoption`, `RELEASE_PIN`; `src/store/store.ts` — `pinFirstAccount`, `adoptLocalOwnerData`, `localOwnerHasAnything`, `localOwnerHasData`, `mayTakeOverInstall`, `installOwner`; `src/api/signIn/auth.ts` — `registerIdentityAuth`; `src/index.ts`

### After Google could not be reached, Google sign-in says "Too many failed attempts", even with Google back
- **Check:** identity mode. Sign-in said "Could not reach Google to verify your login." a few times, then "Too many failed attempts — try again later." (HTTP 429). The machine's network or Google had a fault shortly before.
- **Cause:** every failed check counted as a wrong guess, even one where Google's keys could not be fetched. After 10 the address waited out the 15 minutes, or longer at the public address, where it also went on the security record as a burst of failures. It needs a fresh start or a rotated key, as keys already fetched keep working.
- **Fix:** upgrade: failing to reach Google answers 503 with the same message and is not counted. Without upgrading, wait out the window once the network is back.
- **Fixed in:** `v2.173.0`
- **Code:** `src/api/signIn/identity.ts` — `IdentityUnavailableError`, `#certFor`; `src/api/signIn/auth.ts` — `'/v1/session'`, `noteFailure`

### Google sign-in stalls while another signing key is being refreshed
- **Check:** new Google sign-ins wait during a certificate endpoint outage, even though a recently used signing key is cached. Existing cookie sessions continue to work.
- **Cause:** verification waited for an unrelated shared certificate refresh before consulting a fresh cached key; the request and response body had no application deadline.
- **Fix:** use a build with this fix. A fresh cached key is used immediately, and the complete certificate refresh has a ten-second deadline. An unavailable certificate service is reported as unavailable rather than a bad password.
- **Fixed in:** `v2.185.1` (HB-0687).
- **Code:** `src/api/signIn/identity.ts` — `IdentityVerifier`, `CERT_TIMEOUT_MS`, `IdentityUnavailableError`

### Invalid Google sign-in requests return a server error
- **Check:** a malformed sign-in token, a non-text token or a null JSON header produces HTTP 500 instead of an authentication refusal.
- **Cause:** the verifier assumed token and JSON field types and looked up signing keys on a plain object, including inherited property names.
- **Fix:** use a build with this fix. Invalid token shapes are refused before use, and certificate lookup uses a map.
- **Fixed in:** `v2.185.1` (HB-0688).
- **Code:** `src/api/signIn/identity.ts` — `IdentityVerifier`, `IdentityError`

### An invitation is spent by a Google account that cannot sign in
- **Check:** an invitation becomes used, but its recipient cannot sign in because their email is unverified or excluded by the installation's allowed-email setting.
- **Cause:** invitation redemption verified the token without applying the email admission policy used by sign-in.
- **Fix:** use a build with this fix. Both chat-app and web-chat invitations apply the sign-in admission policy before consuming the invitation. A previously spent invitation must be replaced by its owner.
- **Fixed in:** `v2.185.1` (HB-0689).
- **Code:** `src/api/signIn/identity.ts` — `admittedPrincipal`, `allowedEmailProblem`; `src/api/chat/memberRoutes.ts` — `joiningAccount`

### Account settings show an earlier account's owner controls
- **Check:** overlapping account reads finish out of order during a sign-in change; Settings briefly shows the old account's identity or owner-only controls. Server authorization still applies.
- **Cause:** the page guarded only its session identity update, while the rest of a stale account success or error still updated the account settings.
- **Fix:** use a build with this fix. The entire stale account response is ignored, including failures.
- **Fixed in:** `v2.185.1` (HB-0699).
- **Code:** `web/app/signin.js` — `loadMyAccount`

### A password username receives copies sent to the matching Google email
- **Check:** a local password account has an email-shaped username and sees an agent copy sent to that address, or the recipient picker lists both accounts under that address.
- **Cause:** password usernames were treated as verified email addresses and could bind pending shares before the Google account signed in.
- **Fix:** use a build with this fix. Email recipients and claims use Google identity accounts only. Pending shares mistakenly bound to a password account become available to the verified Google account at its next sign-in. Already accepted copies are not automatically removed.
- **Fixed in:** `v2.185.1` (HB-0665).
- **Code:** `src/api/signIn/accountsAuth.ts` — `registerAccountRoutes`; `src/store/accountStore.ts` — `listAccounts`. `src/store/store.ts` — `ownerForEmail`, `claimSharesForEmail`, `getShareFor`. `src/store/inboxStore.ts` — `listInbox`

### Older account hand-overs leave connections or spare bots under dev-owner
- **Check:** after an older hand-over, the local host or hand-over record identifies the owner, but connections, spare pool bots or other owner-scoped rows remain under dev-owner. Another valid identity account may own a source or agent too.
- **Cause:** earlier hand-overs omitted ancillary rows; the guard treated another account's data as proof that adoption had completed.
- **Fix:** upgrade to a build with this fix. A versioned startup repair transfers existing leftovers to the recorded owner without moving another account's data. It runs once; later dev-owner rows are not repeatedly swept. If ownership is unknown, configure the owner address as described below and sign in.
- **Fixed in:** `v2.185.1` (HB-0624).
- **Code:** `src/store/store.ts` — `runOnce`, `identityInstallOwner`, `adoptLocalOwnerData`

### A member signing in first takes ownership of an identity installation
- **Check:** the installation has no recorded hand-over owner and no already-owned local host. Earlier versions selected whoever signed in first or owned the oldest source.
- **Cause:** identity mode had no explicit owner setting before its first hand-over.
- **Fix:** use a build with this fix and set `HATCHABOT_OWNER_EMAIL` to the owner's Google address before switching to identity mode. Restart and have that verified account sign in. Without an established owner or this setting, the data stays under dev-owner. Existing recorded ownership is preserved; changing the setting does not transfer it.
- **Fixed in:** `v2.185.1` (HB-0625).
- **Code:** `src/api/signIn/firstAccount.ts` — `firstAccountAdoption`; `src/store/store.ts` — `identityInstallOwner`, `installOwner`; `src/config/envCatalog.ts` — `HATCHABOT_OWNER_EMAIL`

### After a failed "Replace authenticator app", no app's codes are accepted
- **Symptom:** after "Replace authenticator app" fails with an error, neither the old app's codes nor the new one's are accepted.
- **Check:** Settings → You → Second factor lists no confirmed authenticator app.
- **Cause:** the old app was deleted before the new one was saved.
- **Fix:** upgrade, then sign in with a backup code or at the private address and add the app again.
- **Fixed in:** `v2.191.0` (HB-1089).
- **Code:** `src/api/signIn/secondFactor.ts` — `'/v1/second-factor/totp/confirm'`

### Still locked out of sign-in after restarting Hatchabot
- **Symptom:** sign-in still answers "Too many failed attempts — try again later." (429) after Hatchabot was restarted.
- **Check:** the journal shows the burst of failures; a lock lasts up to a day and doubles each time it comes back.
- **Cause:** by design since this release (the owner's choice), a lockout is kept across a restart, so a restart no longer gives a guesser more tries.
- **Fix:** wait it out, sign in at the private address, or recover the account. Recovery clears the account's own lockout; a 429 at the public address from the same address right after is that address's lock, which ends on its own, and the private address is not affected.
- **Fixed in:** `v2.191.0` (HB-0836).
- **Code:** `src/api/signIn/auth.ts` — `clearFailures`, `keep`, `lockMsFor`

### The log shows "unhandled route error" for `/v1/login` or `/v1/local-accounts/…`, and the caller got a 500
- **Symptom:** a script that signs in or adds accounts gets "Something went wrong" (500), or the log fills with such lines from a visitor at the public address.
- **Check:** the request sent a username, password or code that is not text: `{"password": 12345678}` in place of `{"password": "12345678"}`.
- **Cause:** the account routes took every field for text. The error was not counted as a failed sign-in, so no limit slowed whoever sent them.
- **Fix:** upgrade: such a field is a wrong answer, refused and counted as one. In a script, put the value in quotes.
- **Fixed in:** `v2.213.0` (HB-2182).
- **Code:** `src/api/signIn/signInGuards.ts` — `asText`

### A password that was just reset is refused as "Too many failed attempts"
- **Symptom:** someone forgot their password and tried it many times; then it was reset (a reset link, by the owner, or `hatchabot accounts reset-password`), and signing in with the new one answers "Too many failed attempts — try again later." Or the reset link itself answers "Too many attempts — try again later." on the phone they had tried on.
- **Check:** the same account signs in once the lock ends (15 minutes, or longer after repeated locks at the public address).
- **Cause:** the guesses at the old password had locked the account's name, and the lock stayed after the password changed.
- **Fix:** upgrade: a new password ends the lock on the name, and a reset link opens on a device that is locked out. Until then wait it out, or use a recovery code, which already cleared it. The device the guesses came from still waits out its own 15 minutes at the sign-in form, and a lock on the second factor stays as it is.
- **Fixed in:** `v2.213.0` (HB-2179).
- **Code:** `src/api/signIn/auth.ts` — `failureCount`, `clearFailures`

### A password user on a Google install has no Change password
- **Symptom:** someone signed in with a password account on an install that uses Google sign-in sees no Change password or recovery-code section in Settings.
- **Check:** the install's sign-in mode is Google with password accounts on.
- **Cause:** the page took everyone there for the Google owner.
- **Fix:** upgrade. Until then the owner can send them a reset link.
- **Fixed in:** `v2.191.0` (HB-1138).
- **Code:** `web/app/signin.js` — `loadAccounts`

### One window shows another account's agents under your name
- **Symptom:** one window shows another account's agents under your name and settings.
- **Check:** another window of the same browser signed in as someone else.
- **Cause:** the account was read only on meta passes and visibility changes, and a meta pass drew the list before that read answered.
- **Fix:** before upgrading, reload the window. After upgrading it follows the sign-in at its next poll.
- **Fixed in:** `v2.191.0` (HB-0954).
- **Code:** `web/app/cards.js` — `refreshNow`; `web/app/signin.js` — `loadMyAccount`, `pagePersonIs`

### "Forgot password?" says a reset link was sent, but none came
- **Symptom:** after "Forgot password?" no message arrives on Telegram, yet the log says `account.recovery_link_sent`; asking again is refused for 5 minutes (an hour at the public address).
- **Check:** the log's `account.recovery_*` line for the account. Since the fix it is `recovery_link_sent` (with `via`, and `notTaken` or `unconfirmed` for the bots tried before it), `recovery_link_unconfirmed` (a bot timed out, lost its connection, or answered with a gateway error page: the message may yet arrive, and its link works) or `recovery_not_delivered` (every bot refused; `notTaken` gives each reason, such as `Forbidden: bot was blocked by the user`).
- **Cause:** only a fetch that failed outright counted as not sent, so Telegram's own refusal (a 403, `ok: false`) was logged as sent, and only one bot was tried.
- **Fix:** unblock the bot in Telegram or message it once (/start), then ask again after the wait; after `recovery_not_delivered` a link they had before still works. After upgrading, a refusal moves on to the next bot they are linked on, then to a Discord bot.
- **Fixed in:** `v2.191.0` (HB-0950).
- **Code:** `src/orchestrator/accounts/telegramRecovery.ts` — `createTelegramRecovery`, `sendTelegram`

### The first-run setup code is refused as too many tries
- **Symptom:** on a new install, the first-run setup code is refused as too many tries after only a few were typed, while someone else was trying sign-ins.
- **Check:** the security log shows sign-in misses for the name `*first-run-setup*`.
- **Cause:** a name typed at the sign-in counted against the setup code's own count.
- **Fix:** before upgrading, wait out the lock and type the code again; after upgrading, a typed name never counts against it.
- **Fixed in:** `v2.191.0` (HB-1434).
- **Code:** `src/api/signIn/auth.ts` — `accountKey`, `bound`; `src/api/signIn/accountsAuth.ts` — `SETUP_BUCKET`

### A password member on a Google install sees nothing under Settings → You
- **Symptom:** with Google sign-in and password accounts beside it, someone signed in with a password account opens Settings → You and sees neither their own password and recovery code nor anything else; on an install with password accounts only, `Loading…` stays there.
- **Check:** the browser's network panel shows `GET /v1/local-accounts/me` failing (a 5xx, or no answer) when the tab opens.
- **Cause:** any failure of that read was taken to mean the Google owner, who has no password account, so the member's own section was hidden, and the roster then refused them.
- **Fix:** open the tab again once the machine answers. After upgrading, only a 404 means the Google owner: any other failure shows their own section with `Your account could not be read just now: <why>. Open this again in a moment.`
- **Fixed in:** `v2.193.0` (HB-1281).
- **Code:** `web/app/signin.js` — `loadAccounts`

### An owner's account manages the people here, and every machine setting refuses it
- **Symptom:** an account that is an owner of this machine (Settings → You shows it the accounts, and it is asked for a second factor as an owner) is answered `Only the owner of this machine…` by the machine's own settings: backups, images, runners, keys, Reach it from anywhere. It was made with `hatchabot accounts create <name> --host-owner` on an install whose owner signs in with Google, or it is account #1 of an install whose database a Google account had set up before.
- **Check:** `hatchabot accounts list` marks the account `(host owner)`, and signed in as it `GET /v1/account` answers `"hostOwner": false`.
- **Cause:** who owns the machine was worked out in several places, some by the mark on the account and others by whom the row for this machine belongs to. In those two states the two differ, so the account was an owner to the accounts' routes and nobody to the machine's.
- **Fix:** upgrade: there is one answer (whom the row belongs to, and every account made as an owner), and every place asks it. Before upgrading, the machine's settings are changed from the account the row belongs to (the Google owner).
- **Fixed in:** `v2.203.0` (HB-1686)
- **Code:** `src/store/machineOwner.ts` — `machineOwners`; `src/store/store.ts` — `isMachineOwner`, `ownsHost`; `src/api/agentChecks.ts` — `ownsLocalHost`

### After "Send a new invitation" the row still says "invitation expired"
- **Symptom:** under Settings → You, pressing **Send a new invitation** on an account whose invitation ran out shows the new link below the list, but the row keeps saying `invitation expired` with the same button, and no "copied" message comes.
- **Check:** the new link is shown under the list, and reloading the page shows the row as `invitation not accepted yet`. The browser has not let the page write to the clipboard: the tab had lost focus, or the browser is asking whether the page may.
- **Cause:** the list was read again only after the copy to the clipboard had answered, so a copy the browser never answered held the row as it was.
- **Fix:** the invitation was made: copy the link shown below the list, or reload and press **Copy invitation**. After upgrading, the row is read again at once, whatever the clipboard does.
- **Fixed in:** `v2.203.0` (HB-1694)
- **Code:** `web/app/signin.js` — `sendResetLink`, `loadAccounts`; `web/app/core.js` — `copyText`

### A shared agent shows its owner's settings or asks a member to make an operation choice
- **Check:** compare the shared agent's settings sheet under the owning account and the member account. Check the unread mark and Recent with separate owner and member conversations. A member with web chat should see their own last message. With an offline runner, check the roster and open web chat. Both should show its offline status. In Usage, check the model price list while a shared agent is waiting for a rebuild. Only the owner should see its machine name, a setup answer in the description, or the choices for a held operation.
- **Cause:** older versions built both replies from the stored agent and selected the owner view from an optional role. A membership labelled owner could select those settings and the owner's conversation. The roster also included the rendered description and runner name. The offline console page named the runner for guests, and Usage could list a pending private model. Editing a rendered template description could leave a previous setup answer in the shared text after the owner changed the answer or copied the agent. Clearing the last field before a move could also expose a rendered description. A folder label made from its full host path could reveal parent directories. Connector labels could reveal Discord server or Slack workspace names. A background restore acknowledgement included the full operation.
- **Fix:** upgrade to a release containing HB-1696. Sign in to the account that owns the agent to see its settings and settle the operation. Members see the basename of a host-path folder and can use the connector links. List and detail show a configured agent's original description with placeholders masked when its template still matches and the visible wording contains no current setup answer. Otherwise members see “Shared agent”. Changing an answer can make the preview visible again. An unchanged description stays visible when the owner adds the first environment field. Pushing a definition to a clone carries the master’s decision about sharing its description. A configured legacy agent keeps its description private across rollback and upgrade. The price list uses the shared agent’s recorded running model and source. The settings switcher skips moved copies using a flag that keeps the destination private.
- **Fixed in:** `v2.204.0` (HB-1696)
- **Code:** `src/orchestrator/lifecycle/agentView.ts` — `publicAgent`; `src/orchestrator/lifecycle/agentList.ts` — `createAgentList`; `src/api/agents/lifecycleRoutes.ts` — `registerLifecycleRoutes`

### A removed account's problem report drafts, preferences or notes are still in the database and its backups
- **Check:** after the machine's owner removed an account (Settings → You → **Remove**), its rows are still there: `sqlite3 data/hatchabot.sqlite "SELECT DISTINCT owner_id FROM problem_reports WHERE owner_id LIKE 'acct-%' AND owner_id NOT IN (SELECT id FROM local_accounts)"` (or the database `HATCHABOT_DB` names) lists an id, and so do `owner_prefs`, `recommendation_dismissals`, `agent_todos` or `operator_profile` in place of `problem_reports`. Every account made on this machine has an `acct-` id, so an `acct-` id no account has is a removed account's. Other owners have no account here and are left out: a Google account's id (`user-…`, from identity mode) and `dev-owner` (the shared password's).
- **Cause:** removing an account took its sign-in (password, sessions, second factors, remembered browsers, command-line tokens) and nothing else. What other features keep under its id stayed for good, in the database and every backup made after: its "Report a problem" drafts (its own words), preferences, Recommended "Not now"s, management proposals, agent classes, planned agents, "About the operator" text, group order, unread marks, unlinked Telegram ids, the words it gave about its agents (why it switched a model or set a budget, and what went wrong), and its usage and security trends. The usage trend also came back: every few minutes the usage pass wrote a day for each owner of a deleted agent, a removed account's too.
- **Fix:** upgrade: removing an account takes these with it, in the one transaction that removes the account, so a removal that fails leaves everything as it was, and the usage pass leaves a removed account out. What another account or the machine needs stays, each for a reason `src/store/ownerCleanup.ts` gives: what its deleted agents cost (each agent's readings and cost days), a seat it had on another person's agent (a restore of an older backup takes the person off that agent again by it), a share waiting in someone's inbox, the machine's security record, a Google sign-in still being ended. Another account's agent that still ran on one of its classes keeps that class's memory cap and swap as its own. An account removed before the upgrade keeps its rows. After the upgrade, with the id from the check, run `DELETE FROM problem_reports WHERE owner_id LIKE 'acct-%' AND owner_id = '<id>' AND owner_id NOT IN (SELECT id FROM local_accounts);`, and the same for each table a `forget` step of `OWNER_CLEANUP` names (`owner_prefs`, `recommendation_dismissals`, `mgmt_proposals`, `agent_todos`, `operator_profile`, `agent_group_order`, `agent_seen`, `telegram_unlinks`, `mgmt_heartbeat`, `posture_snapshots`, `usage_snapshots`, `model_changes`, `token_actions`, `token_incidents`). Before `agent_classes`, give the agents still naming one of its classes the class's limits: `UPDATE agents SET memory_cap = COALESCE(memory_cap, (SELECT c.memory_cap FROM agent_classes c WHERE c.id = agents.class_id)), swap_allowance = COALESCE(swap_allowance, (SELECT c.swap_allowance FROM agent_classes c WHERE c.id = agents.class_id)), class_id = NULL WHERE class_id IN (SELECT id FROM agent_classes WHERE owner_id = '<id>' AND owner_id LIKE 'acct-%' AND owner_id NOT IN (SELECT id FROM local_accounts));`, then delete from `agent_classes` the same way. Before the upgrade, a `usage_snapshots` delete by hand comes back at the next usage pass. A backup made before keeps them until the backups age out.
- **Fixed in:** `v2.204.0` (HB-1742)
- **Code:** `src/store/ownerCleanup.ts` — `OWNER_CLEANUP`, `forgetOwnerRows`; `src/store/accountStore.ts` — `deleteLocalAccount`; `src/store/store.ts` — `deletedAgentOwners`, `forgetAgentClasses`

### A chat invitation shows the owner's recovery details
- **Check:** a guest joining a chat app saw details of an operation in Alerts. The agent belongs to the original local owner on a shared-password installation or after a partial handover to the first account.
- **Cause:** the join route used the local owner's identity to choose the refusal text.
- **Fix:** upgrade to the release containing this fix. The owner can settle the operation in Alerts. The guest can then use the same invitation.
- **Fixed in:** `v2.205.0` (HB-1663).
- **Code:** `src/api/chat/memberRoutes.ts` — `refuseAgentWork`; `src/api/agentChecks.ts` — `refuseAgentWork`

### An in-flight request shows private details after an agent changes owner

- **Symptom:** during first-account adoption, a class change or definition push shows a recovery outcome to the previous owner. A waiting backup restore can also show a provider error or the location of a safety copy. A former owner may see a busy refusal or source-switch result, or a member may briefly lose an agent from the roster or Recent.
- **Check:** sign in to the account that now owns the agent and check Alerts for its operation. Compare that with the response the previous account received during the handover.
- **Cause:** these replies used ownership from before a file read or restore. A class could also retain a reference to an agent that had moved to another owner.
- **Fix:** upgrade to a release containing HB-1816. Use the current owner’s account to see recovery details. After a handover, Start and agent edits give the previous owner “Not found”. A definition push uses those words for a child that moved. Owner-scoped source switches count and name the agents the requester still owns. Roster and Recent show what the requester’s current seat permits.
- **Fixed in:** `v2.205.0` (HB-1816).
- **Code:** `src/orchestrator/lifecycle/classChanges.ts`, `src/orchestrator/definition/definitionPush.ts`, `src/api/data/backupRoutes.ts`, `src/store/agentWorkState.ts` — `agentWorkState`.

### First-account handover reports that it is busy

- **Symptom:** the switch to family accounts reports “Account handover is busy”. During a first identity sign-in, the account may briefly show an empty fleet. An older release could send the shared-password user an export or a chat result after the agent changed owner.
- **Check:** look for an open agent console, a download, a restore or an active chat turn. For identity sign-in, the service log records the handover error and the delay before the designated account can retry. For command-line host-owner creation, check whether the Hatchabot service is running.
- **Cause:** transferring the installation changes ownership of agents, the local machine and shared credentials together. Handover allows five seconds for already admitted work to finish. A busy installation keeps its current owner.
- **Fix:** close open consoles and let active work finish. Retry the family switch, or use the designated identity account after the logged wait. For first-run setup while the service is running, use the installer's setup code in the browser. To create a claim link or CLI token, follow the stop, create and restart commands printed by the CLI for your service manager. On an older install, upgrade to the release containing HB-1817.
- A handover attempted through a separate database connection while the service runs returns HTTP 503 with instructions to use the running service or stop it before retrying. Ordinary CLI writes can continue.
- If recovery reports a busy handover, retry with the same recovery code once the handover finishes. The code is spent only after admission.
- A shared-password user who keeps a member seat on a transferred agent starts a fresh member chat and Recent preview. Late replies to an earlier owner turn stay in the owner transcript. On upgrade, an agent created after the recorded handover keeps its member chat unless a retained owner seat identifies a transfer. When earlier records cannot establish who owned the conversation, the member starts a fresh chat.
- **Fixed in:** `v2.205.0` (HB-1817).
- **Code:** `src/util/adoptionBarrier.ts` — `AdoptionBarrier`. `src/store/instanceLock.ts` — `offlineAdoptionLock`. `src/api/signIn/firstAccount.ts` — `firstAccountAdoption`.

### A CLI token stopped working after the switch to accounts

- **Symptom:** a script or the CLI gets HTTP 401 after the first account takes over the installation.
- **Check:** sign in as the new owner. The home screen reports how many shared-owner token rows ended, including expired rows still stored. The notice stays until dismissed, alongside the latest security alert. Check whether the client still uses a token created before the switch.
- **Cause:** anyone with the household password could create a personal token. Adoption revokes those tokens in the same transaction that transfers ownership. On an older installation, an upgrade that repairs leftover shared data also saves this notice for the established owner’s next sign-in.
- **Fix:** make a token in **Settings → Security → Access tokens** and replace the saved credential in the affected client. For the command line, use `hatchabot login`. A token issued by `accounts create --host-owner --cli-token` already belongs to the new owner. Open pairing windows for the shared owner close. Existing Telegram, Discord and Slack chats keep working. In **Settings → You**, confirm a carried-over Telegram or Discord ID that is yours before using it for password resets. Pairing as yourself again also confirms it. At the public address, either action asks for a fresh second factor. Until then, an existing confirmed seat can still receive resets, and new-device alerts stay available in the app.
- **Fixed in:** `v2.205.0` (HB-1820)
- **Code:** `src/store/store.ts` — `adoptLocalOwnerData`. `src/store/accountStore.ts` — `revokePersonalCliTokens`. `src/store/adoptOwnerColumns.ts` — `OWNER_COLUMNS`.

### A second-factor prompt or an open panel belongs to the previous account

- **Check:** the page switched accounts while a request was waiting for a reply. The prompt appears after the switch, or an open panel and its draft survive the switch and the expected reload never starts.
- **Cause:** a delayed challenge took its identity from the page when the reply arrived. Separately, a failing feature reset could interrupt the remaining cleanup.
- **Fix:** reload the page and start the action again in the intended account. With the fix, each request checks its original session before it prompts and before it retries. A write started before the page knows who is signed in reads its account first. The agent sheet closes and cancels its pending work on sign-out or an account switch even if clearing an invitation fails.
- **Fixed in:** `v2.205.0` (HB-1672).
- **Code:** `web/app/signin.js` — `bindAccountWrite`, `sfFetch`, `pagePersonIs`. `web/app/core.js` — `api`, `requireRequestSession`, `runPageHooks`. `web/app/sheet.js` — `v2Close`.

### A token, import question or sign-in prompt appears after someone else signs in

- **Check:** the first account requested a CLI token, imported a file or started a second-factor check. The tab recognised a different account while the first action was still waiting. Before the page reloaded, the token or image question appeared, Settings opened to enrolment, or the new account's verification prompt closed. A closed and reopened Settings panel could receive the earlier opening's key, claim link or authenticator setup. A restore, move or Google Connect could continue in the new opening. An open agent console could also lose its unread marker during the switch.
- **Cause:** the reply handler used the account or prompt on screen when the reply arrived. Closing the old console also acknowledged its chat using the new session.
- **Fix:** reload the tab and check the signed-in account before continuing. If a CLI token was shown or copied across accounts, revoke it from the account that created it in **Settings → Security**. In the fixed page, each secret, copy, question and retry belongs to the account and opening that requested it. The first account read clears a secret or dismisses a queued question if it belongs to someone else. Account cleanup unloads every console tab and preserves unread markers. If two reset links or CLI tokens were requested in the same panel, the most recent press controls the displayed value, clipboard fallback and confirmation. The Copy buttons for recovery and backup codes stop using a code as soon as its dialog closes or its account changes.
- **Fixed in:** `v2.205.0` (HB-1842).
- **Code:** `web/app/core.js` — `openingRequest`, `setRequestOwner`. `web/app/security.js` — `newCliToken`. `web/app/templates.js` — `importAgentFile`. `web/app/signin.js` — `signInFailure`, `sfDone`, `sfUsePasskey`. `web/app/console.js` — `closeConsole`.

### The session ended while Settings was issuing backup codes or sign-in was replacing a recovery code

- **Symptom:** the authenticator or passkey was added, but its new backup codes never appeared. A replacement recovery code could also appear over the sign-in screen.
- **Check:** the tab returned to sign-in while the final confirmation or recovery was waiting. After signing back in, check **Settings → You** for the new factor.
- **Cause:** the browser discarded an enrolment reply together with the expired Settings opening. Recovery could finish displaying its reply after a fleet read had ended the sign-in.
- **Fix:** keep the tab open and sign back in as the account that requested the codes. The fixed page holds codes returned for that owner until the account returns. If the tab was reloaded or closed, make new codes in **Settings → You**.
- **Fixed in:** `v2.205.0` (HB-1842).
- **Code:** `web/app/signin.js` — `sfKeepIssuedCodes`, `acctRecoverSubmit`, `pageSecretLater`, `pageSecretsBack`.

### New backup codes or a new recovery code never appeared: the account here changed, or Settings closed, while they were made
- **Symptom:** you asked for new backup codes or a new recovery code, or added an authenticator app or a passkey, and no codes were shown; the old ones, if there were any, no longer work. Or a message flashed that new codes were made "for the account signed in before" and the page loaded again before it could be read.
- **Check:** while the request waited, another account was signed in on the same browser (in another tab, or the sign-in after the session ended was someone else's), or Settings was closed before the answer came. **Settings → You** shows the codes were made: a recovery code dated today you never saw, or backup codes you never saved.
- **Cause:** the server made the codes. The page dropped them when they answered to a page that was another account's by then, or to a Settings panel already closed; it said nothing, or said it in a toast the reload took away at once, and kept them nowhere.
- **Fix:** sign in as the account they were for and make new ones: **Settings → You → Second factor → New backup codes**, or **Settings → You → Recovery code → Make a new code**; the new ones replace the lost ones. With the fix, codes that answer after their own person closed Settings are shown to them once Hatchabot has checked that they are still the one signed in in this browser (signed out meanwhile, in another tab: the codes wait behind the sign-in, and are theirs when they sign in again). Codes for another account than the one here now are not shown: a notice says which codes were made and how to make new ones, and the reload for the new account waits until it is closed. The codes are stored nowhere. A second request for codes, pressed while one is still out, waits for the first's codes to be shown; whether it then fails or makes new ones, the codes shown last are the ones that work.
- **Fixed in:** `v2.211.0` (HB-0523)
- **Code:** `web/app/signin.js` — `pageSecretLost`, `pageSecretNotHere`, `pageSecretLater`, `pageSecretsBack`, `sfKeepIssuedCodes`, `pageCodesTurn`, `newRecoveryCode`; `web/app/core.js` — `askNotice`

### After signing back in, older backup codes or an older recovery code was shown, and the next request for codes never finished
- **Symptom:** you made new backup codes or a new recovery code twice (or added an authenticator app and then made new codes) while the session ended or Settings closed, and after signing back in the codes shown were the older ones, which no longer work. Or the next **New backup codes** or **Make a new code** stayed busy and never sent.
- **Check:** **Settings → You** shows codes made later than the ones you saved: the recovery code's date, or how many backup codes are left. Reloading the page frees a button that stayed busy.
- **Cause:** each set of codes made replaces the one before. The page kept every set it could not show at once, for its person, and gave them all back at the next sign-in in the order they were kept, not the order they were made; each one put up replaced the last in the same window, so an older set could be the one left on the screen. What waited on a set that was put over (the request that made it, and the next request of its kind, which waits for its codes to be shown) was never told it was done.
- **Fix:** make new ones: **Settings → You → Second factor → New backup codes**, or **Settings → You → Recovery code → Make a new code**; the new ones replace every older set. With the fix, only the newest codes of each kind are kept and shown for a person, whatever order they came in on one page; an older set is never shown over a newer one, and closing the newest is done with the older ones too, so the next request goes on. A sign-in with a recovery code no longer shows the used-up code while it loads the agents: the new code is the only one shown. Codes kept when the read made for them failed are shown at the page's next refresh, not left waiting. Two tabs that each make codes can still each show theirs, and only the set made last works: when in doubt, make new ones in one tab.
- **Fixed in:** `v2.211.0` (HB-1971)
- **Code:** `web/app/signin.js` — `pageCodesIssued`, `pageCodesDisplaced`, `pageSecretOver`, `pageSecretAway`, `pageSecretLater`, `pageSecretsPutAway`, `pageSecretsServe`, `showBackupCodes`, `showRecoveryCode`, `sfKeepIssuedCodes`, `newRecoveryCode`, `acctRecoverSubmit`; `web/app/cards.js` — `fleetIdentity`; `web/app/core.js` — `latest`

### Family accounts were turned on, but the new account's recovery code was never shown
- **Symptom:** you pressed **Turn on family accounts** and closed Settings before it answered. Family accounts came on (you now sign in with the username you chose), but no recovery code appeared, and Settings → You says one was made.
- **Check:** the sign-in screen asks for a username; **Settings → You → Recovery code** shows a code dated the day of the switch that you never saw.
- **Cause:** the switch makes the new account's recovery code and sends it once, in its answer. The page let an answer that came after Settings closed go, the code with it, and said nothing.
- **Fix:** sign in with the new username and make a new one: **Settings → You → Recovery code → Make a new code**. With the fix, the code is kept for the new account and shown once you sign in with the new username, after the restart; it says which username to sign in with. It is not shown to the shared password's owner (every install with a shared password has the same one), and signing in with the shared password again before the restart does not lose it. A reload for the new account waits for the switch's answer and its code. If someone else signs in on this browser first, they see a notice, without the code, that says where to make a new one.
- **Fixed in:** `v2.211.0` (HB-1972)
- **Code:** `web/app/signin.js` — `turnOnFamilyAccounts`, `familyCodeLater`, `familyCodeAway`, `pageSecretLater`, `pageSecretsBack`, `pageSecretsPutAway`, `pageHold`; `src/orchestrator/accounts/familyAccounts.ts` (the code, with `ownerId`)

### “Confirm it is you” stays open after closing an agent sheet or console

- **Check:** at the public address, a move or restore asked for a second factor. Its sheet has closed or switched agents, the same person is signed in, and no other action is waiting for verification. A console can also ask after you close it or select a different shared chat. After a refused snapshot restore, reopening the editor can leave Save disabled.
- **Cause:** the browser kept the verification prompt for the whole account after its requesting sheet closed. The console credential read could also outlive its opening, and cancelling a restore prompt lost the original refusal.
- **Fix:** cancel the stale prompt or passkey picker. Reopen the agent sheet to start the action again. With the fix, closing a sheet ends its wait immediately. The picker and prompt close and the unused code is erased when the last waiting action leaves. A routine pairing refresh keeps a confirmed move on its pane until the server answers, including during verification and retry. Closing during verification of a refused restore leaves the file editable after it reloads.
- **Fixed in:** `v2.206.0` (HB-1849).
- **Code:** `web/app/signin.js` — `askSecondFactor`, `signInFailure`, `sfFetch`, `sfUsePasskey`. `web/app/sheetstate.js` — `AgentSheetSession`. `web/app/console.js` — `openGateway`, `nextConsoleOpening`.

### An agent says its gateway token predates the change of owner

- **Check:** Sign in as the account that took over the household’s agents. Look for the gateway-token notice on the agent’s home card or in Overview. For an older install, the agent’s machine must be reachable so Hatchabot can check its saved console mode. A stopped agent can be checked without starting it.
- **Cause:** The agent used a token-mode console under the shared household login. Anyone who saved that token and can reach the gateway can still use it after the handover.
- **Fix:** Choose **Rebuild** on the agent’s Overview. An older installation may say the token *may* predate the change when its history is incomplete. A notice that the new token awaits verification means Rebuild issued it and still needs to check the running gateway and its saved configuration. Hatchabot checks the file selected by the gateway’s configuration path or state directory. A restore that cannot verify the key rolls back. For an interrupted restore held at this check, **Put back the copy from before** restores the safety copy. Open the console again from the agent’s page. If Rebuild was interrupted, check its outcome in the Setup log and use **Try again** if offered.
- **Fixed in:** `v2.206.0` (HB-1824).
- **Code:** `src/orchestrator/provisioning/adoptedGateway.ts` — `classifyAdoptedGateway`, `settleGatewayReplacement`, `confirmGatewayReplacement`. `src/orchestrator/provisioning/rebuild.ts` — `markRebuilt`.

### A gateway key renewal asks you to check the agent’s machine after a restart

- **Check:** Open the agent’s Setup log. Look for a message about an unconfirmed Docker daemon, a Docker context endpoint that could not be identified, or a missing gateway container. The gateway-token notice is still on the agent’s card.
- **Cause:** Rebuild was interrupted before it could confirm which daemon received the seed, or the host, Docker endpoint or engine changed before verification finished. Repointing a named Docker context can cause this even if a cloned machine has the same engine ID. An upgrade can also find a pending key saved by an older release. Even on the original daemon, Docker needs the container to locate the gateway’s config on its volume.
- **Fix:** Check that Hatchabot is using the intended Docker machine and that the agent’s volume is there. If Docker cannot identify the context endpoint, check the selected context on the machine running Hatchabot, then choose **Try again** on the held operation. Choose **Retry** on the failed agent to issue a fresh key on its saved volume. This also works when the gateway container is gone. If the volume is missing, reconnect it before Retry. If you intend to start with empty history and the agent offers **Rebuild here, empty**, confirm that choice. Hatchabot waits for any previous seed writer to stop before creating the new volume. The notice clears once the running gateway accepts the key and its saved configuration matches.
- **Fixed in:** `v2.207.0` (HB-1854).
- **Code:** `src/orchestrator/provisioning/adoptedGateway.ts` — `stageGatewayReplacement`, `settleGatewayReplacement`. `src/orchestrator/lifecycle/operationsResume.ts` — `resumeOperations`.

### The family-account switch or Tailscale link reverts after restart

- **Check:** On an embedded install that supplies the internal `HATCHABOT_ENV_FILE` override at startup, compare the relevant setting in that file with the one in the working directory’s `.env`. For family accounts look for `HATCHABOT_AUTH=accounts`. For Tailscale look for `HATCHABOT_PUBLIC_URL`.
- **Cause:** Older versions saved both settings in the working directory even when the service loaded its settings from another file.
- **Fix:** If the switch already created the owner account, set `HATCHABOT_AUTH=accounts` in the selected settings file and restart. For Tailscale, save the link again after upgrading.
- **Fixed in:** `v2.207.0` (HB-1868)
- **Code:** `src/api/routes.ts` uses `envFilePath` from `src/config/envFile.ts` for both writers.

### The claim link from `hatchabot accounts create` points to the wrong listener

- **Check:** With no public URL configured, compare the printed link with the scheme, address and port shown by `hatchabot doctor`. A native HTTPS install or one bound to a specific interface could get a link starting with `http://localhost`.
- **Cause:** The CLI used only the listener’s port when building the fallback link.
- **Fix:** For an existing link, replace its origin with the address used to open Hatchabot and keep the claim query private. Without a public URL, open the local link on the machine running Hatchabot. To give someone a link they can open on another device, set `HATCHABOT_PUBLIC_URL` to the address they use. A scoped IPv6 listener requires a browser-usable public URL before account creation.
- **Fixed in:** `v2.207.0` (HB-1891)
- **Code:** `src/cli.ts` uses `serviceUrl` from `src/doctor.ts`.

### Google sign-in returns HTTP 429 while verification keys load

- **Check:** Check whether several sign-ins from the same client are waiting for Google verification.
- **Cause:** Each sign-in now reserves a place in the client limit while it waits for keys. Older versions checked only completed failures.
- **Fix:** Let the pending sign-ins finish and retry. A successful sign-in or an unavailable key service returns its place.
- **Fixed in:** `v2.209.0` (HB-1242).
- **Code:** `src/api/signIn/auth.ts` — `registerIdentityAuth`, `reserve`.

### A restart clears some username sign-in limits

- **Check:** Compare the time of restart to the 15-minute default sign-in window. Earlier versions retained only 500 typed-name buckets before omitting additional unknown names.
- **Cause:** Retaining a separate row for each miss limited the number of distinct locks that fit in the same space.
- **Fix:** Upgrade. Each locked unknown name uses one expiry row. Up to 5,000 such locks survive restart. Both kinds of stored lock last until their original expiry, including after a change to the sign-in limit or eviction from memory.
- **Fixed in:** `v2.209.0` (HB-1392).
- **Code:** `src/api/signIn/auth.ts` — `keep`, `keepThrottleIn`.

### An owner’s reset link stops working while a recovery message is being prepared

- **Check:** Check whether someone requested **Forgot password?** around the time the owner issued the link.
- **Cause:** Recovery previously replaced a live claim at the private address. At either address, delivery setup could finish after the owner issued a newer link.
- **Fix:** Use the live owner link. If an older installation already replaced it, ask the owner for another link and upgrade. A private recovery can send a replacement after five minutes. Self-service links issued before the upgrade have no origin marker and remain protected until they expire.
- **Fixed in:** `v2.209.0` (HB-0458).
- **Code:** `src/orchestrator/accounts/telegramRecovery.ts` — `createTelegramRecovery`. `src/store/accountStore.ts` — `setLocalAccountClaim`.

### Hatchabot answers "does not know the name …, and nobody signs in here, so it refused this"

- **Symptom:** After an upgrade, Hatchabot at a domain name of your own (`https://hatchabot.example.org`, through a proxy) answers only 403: "Hatchabot does not know the name hatchabot.example.org, and nobody signs in here, so it refused this: …". `http://localhost:8080`, the machine's address and its tailnet address work.
- **Check:** Sign-in is off (`HATCHABOT_AUTH` is unset or `password`, and `HATCHABOT_PASSWORD` is not set), and `HATCHABOT_PUBLIC_URL` does not name that address. The log has `request.unknown_name_refused` with the name.
- **Cause:** With sign-in off, every request is the owner's. A web page opened in a browser on the Hatchabot machine could make its own name answer `127.0.0.1` and then use Hatchabot as you: read your agents, or mint itself a command-line token. Hatchabot now refuses a request sent to a name that somebody outside could own. Addresses, names with no dot, home names (`.local`, `.lan`, `.home`, `.home.arpa`, `.internal`, `.localdomain`, `.fritz.box` and the like), tailnet names and the machine's own name pass.
- **Fix:** Set `HATCHABOT_PUBLIC_URL` to your address, `https://` included, and restart Hatchabot, or turn sign-in on (`HATCHABOT_AUTH=accounts`).
  With accounts on, the first account made in a browser on the machine itself needs no set-up code only at `http://localhost:8080` or the machine's own name; at another name the page asks for the code from the log.
- **Fixed in:** `v2.213.0` (HB-2178).
- **Code:** `src/api/requestOrigin.ts` — `strangersHost`, `namesThisMachine`, `registerHostCheck`. `src/api/signIn/accountsAuth.ts` — `onThisMachine`.
