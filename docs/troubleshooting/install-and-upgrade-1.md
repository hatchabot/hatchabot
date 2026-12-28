# Troubleshooting: Install and upgrade (part 1 of 3)

Covers: installing, upgrading and rolling back Hatchabot, `hatchabot doctor`, the service and its `.env`, the setup guide, and uninstalling.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file. This area is in 3 parts: part 1, [part 2](install-and-upgrade-2.md), [part 3](install-and-upgrade-3.md).

## Install and upgrade

### The page shows, but nothing on it works: no agents, no sign-in, buttons do nothing
- **Check:** open `/app/core.js` at the app's address in the same browser. JavaScript text means the page's scripts are served; "Not found" means they are not. The browser's console (F12) then says "… is not defined" for each one missing, and with a proxy or filter in front of Hatchabot, its log shows `/app/` requests refused.
- **Cause:** since v2.191.0 the page's code is not inside the page: `web/index.html` is markup, and its scripts are the files in `web/app/`, which the page loads from `/app/NAME.js`. An install missing that folder (a checkout copied by hand, a partial copy of `web/`), or something in front of Hatchabot that only lets through the page and `/v1/`, leaves the page with no code.
- **Fix:** put the release back whole (`hatchabot upgrade` to the release you run; in a git checkout, `hatchabot doctor` says "Checkout has local changes" and names them, a missing file included), or let `/app/` through the proxy or filter as it lets `/` through. A tab left open from before an upgrade shows "Hatchabot was just upgraded. Reload to finish." (since 2.192.0): press Reload.
- **Fixed in:** —
- **Code:** `src/api/machine/pageRoutes.ts` — `registerPageRoutes`, `pageScripts`, `upgraded`; `src/api/signIn/auth.ts` — `PAGE_SCRIPT_PATH`; `web/index.html`; `web/sw.js`; `web/upgraded.js`

### Linux: every agent fails with "Could not create the agent volume", while your terminal runs `docker` fine
- **Check:** `hatchabot doctor` prints "Service running, but it cannot use Docker — it started before your user joined the docker group".
- **Cause:** the service runs under your systemd user manager, whose groups are fixed when it starts; joining the docker group and logging back in quickly (or `newgrp`) leaves the old manager running without the group.
- **Fix:** `sudo systemctl restart user@$(id -u)` (or reboot). Since v2.132.0 the service starts through `sg docker`, so this does not recur (doctor has named it since v2.34.7).
- **Fixed in:** `v2.132.0`
- **Code:** `src/doctor.ts` — `serviceDockerDenied`; `scripts/with-docker.sh` — `sg docker`

### `hatchabot doctor`: "Docker is installed but not reachable" or "Docker is not installed"
- **Check:** the doctor line itself; `docker info` in a terminal.
- **Cause:** the Docker daemon is not running (Docker Desktop closed on a Mac), or on Linux your user is not in the docker group.
- **Fix:** start Docker. On Linux: `sudo usermod -aG docker $USER`, then log out and in (and see the entry above). Since HB-1728 the doctor asks the Docker the service is on (the docker context its start wrote down), and since HB-1732 it names it: "Docker does not answer on the docker context "…", the one Hatchabot's service runs its agents on", with both ways on: start that Docker, or `DOCKER_CONTEXT=<its context>` in `.env`, then restart Hatchabot. When the doctor is fine and Hatchabot says Docker did not answer, see "Hatchabot says Docker did not answer, or its agents are missing, while `docker info` in a terminal works" in [docker-disk-and-memory.md](docker-disk-and-memory.md).
- **Fixed in:** — (the context named since `v2.204.0`, HB-1732)
- **Code:** `src/doctor.ts` — `doctorReport`, `dockerUnreachedLine`

### `hatchabot doctor`: "Control plane not answering at http://localhost:8080" (or at an old port), while the app works on another port or address
- **Check:** `.env` sets `PORT`, or `HATCHABOT_BIND` to one address, and the app answers there. Doctor was run with no `--url`, and either no `HATCHABOT_URL` was set, or the one in `~/.config/hatchabot/env` is this machine's (`http://127.0.0.1:<port>`, which `scripts/setup-host.sh` saves) with the port from before a change.
- **Cause:** with nothing chosen, doctor asked the CLI's default, `http://localhost:8080`, whatever the service's `.env` said. A saved local URL was asked as it was, so after a `PORT` or `HATCHABOT_BIND` change doctor probed the old address.
- **Fix:** upgrade: doctor asks the listener the `.env` describes (https with `HATCHABOT_TLS_CERT`, its `PORT`, its `HATCHABOT_BIND` address), as `scripts/restart.sh` does, unless `--url` is given or the saved URL is another machine's. A saved name (a full name, a `.local` name, a tailnet name) that resolves to this machine counts as this machine; one that does not resolve within 1.5 seconds is kept. The shell's own `PORT`, `HATCHABOT_BIND` or `HATCHABOT_TLS_CERT` play no part. Other commands still use the saved URL: change it in `~/.config/hatchabot/env` after a port change. On an older release: `hatchabot doctor --url http://<address>:<port>`.
- **Fixed in:** `v2.178.0`
- **Code:** `src/doctor.ts` — `gatherFacts`, `serviceUrl`, `servicePort`, `doctorTarget`, `addressesOf`; `src/cli.ts` — `'doctor'`

### `hatchabot doctor` reports another Docker's images and containers, or "Docker is installed but not reachable", while agents run
- **Check:** `.env` sets `DOCKER_HOST` (or `DOCKER_CONTEXT`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`), and your shell does not, or sets another; or the shell sets one the `.env` does not (`env | grep ^DOCKER_`).
- **Cause:** doctor ran `docker` with the shell's settings, so it asked the shell's daemon, not the one the service uses.
- **Fix:** upgrade: doctor's Docker checks use only the `.env`'s `DOCKER_*` settings, as the service does; the shell's are left out. On an older release, run doctor with the same `DOCKER_*` values as the `.env`, and unset any others.
- **Fixed in:** `v2.178.0`
- **Code:** `src/doctor.ts` — `serviceDockerEnv`, `gatherFacts`, `swapFacts`

### `hatchabot doctor` reports another database, backup folder, runtime image or set of containers than the service uses
- **Check:** your shell sets `HATCHABOT_DB`, `HATCHABOT_BACKUP_DIR`, `HATCHABOT_IMAGE`, `HATCHABOT_PREFIX`, `HATCHABOT_AGENT_NETWORK`, `HATCHABOT_AGENT_SWAP`, `HATCHABOT_PUBLIC_*` or `PORT` (`env | grep -E '^(HATCHABOT_|PORT=)'`) to something other than the `.env`.
- **Cause:** doctor read these from the shell first and the `.env` second. The service reads only its `.env`, so doctor checked a database, folder, image or port the service does not use.
- **Fix:** upgrade: doctor reads the service's settings from the `.env` alone. On an older release, unset those variables in the shell before running doctor.
- **Fixed in:** `v2.178.0`
- **Code:** `src/doctor.ts` — `gatherFacts`, `swapFacts`, `publicAccessFacts`

### `hatchabot doctor` never finishes, or stops with no report, on an install that serves HTTPS itself
- **Check:** `HATCHABOT_TLS_CERT` is set; `curl -vk https://localhost:<port>/` starts an answer and then the connection drops.
- **Cause:** the HTTPS probe waited for the answer's end and had no way out when the connection closed before it, nor any deadline for the whole answer.
- **Fix:** upgrade: the probe gives up after 10 seconds, or as soon as the answer is cut off, and the report says "Control plane not answering … (the answer was cut off)". Then look at the service: `journalctl --user -u hatchabot -n 50`.
- **Fixed in:** `v2.178.0`
- **Code:** `src/doctor.ts` — `probeControlPlane`

### `hatchabot doctor`: "Control plane not answering" with a certificate error, on an install that serves HTTPS on a LAN or tailnet address
- **Check:** `.env` sets `HATCHABOT_TLS_CERT`, and `HATCHABOT_BIND` to one address (a LAN or tailnet IP). The app answers in a browser there. Doctor's line names a certificate or a hostname/IP that does not match.
- **Cause:** doctor trusted the install's own certificate, but skipped the check of the name in it only for loopback. A certificate made for a host name does not name the bind address, so the probe of this machine's own listener failed.
- **Fix:** upgrade: doctor skips the name check for the address the `.env` binds to too, when that is an IP address (a bind that is a name is checked by name, as a certificate can hold it), and still checks that the certificate is the install's own. Each probe uses its own connection, so one that skipped the name check lets no later one through. On an older release: `hatchabot doctor --url https://<a name the certificate holds>:<port>`.
- **Fixed in:** `v2.178.0`
- **Code:** `src/doctor.ts` — `probeControlPlane`, `gatherFacts`

### `hatchabot doctor`: "Control plane not answering … (unable to verify the first certificate)", with a certificate made by mkcert or your own authority
- **Symptom:** the app answers in a browser and the other `hatchabot` commands work, but doctor says "Control plane not answering at https://localhost:<port> (unable to verify the first certificate)".
- **Check:** `openssl x509 -in <the file HATCHABOT_TLS_CERT names> -noout -subject -issuer` prints two different names, and that file does not hold the issuer's certificate.
- **Cause:** doctor took the install's certificate only when it was self-signed, or when the authority that signed it was in the file or a known one. The other commands take the certificate as the file names it.
- **Fix:** nothing is wrong with the install. Upgrade: doctor takes the certificate as the other commands do.
- **Fixed in:** `v2.212.0` (HB-1429).
- **Code:** `src/doctor.ts` — `probeControlPlane`; `src/config/installTls.ts` — `pinnedRequest`

### `hatchabot doctor`: "Control plane not checked … the install's certificate, HATCHABOT_TLS_CERT=…, cannot be used"
- **Symptom:** doctor says "Control plane not checked at https://localhost:<port>: the install's certificate, HATCHABOT_TLS_CERT=<file>, cannot be used: there is no such file" (or "this user may not read it", "it is a folder", "there is no PEM certificate in it"). Before the fix it probed the listener without the certificate and said "Control plane not answering at … (… self-signed certificate …)", or gave the file's `EACCES`, which named neither the setting nor what to do.
- **Check:** as the user who ran doctor, `openssl x509 -in <file> -noout -subject` fails on the file the line names (a relative `HATCHABOT_TLS_CERT` is from the install folder, where the service opens it).
- **Cause:** the certificate `.env` sets cannot be used. The `hatchabot` command refuses its install's own https address until it is put right (see "A hatchabot command says the install's certificate, or its settings, cannot be used"), and doctor, asked about that address (loopback or `HATCHABOT_BIND`, in any spelling, at the install's `PORT`: the CLI's own decision), says so and asks nothing. Another address, such as `hatchabot doctor --url` at another port, is probed as before, without the certificate.
- **Fix:** point `HATCHABOT_TLS_CERT` in `.env` at the certificate the service serves, or let doctor's user read it; restart the service if that changes the certificate it serves.
- **Fixed in:** `v2.211.0` (HB-1982).
- **Code:** `src/doctor.ts` — `probeControlPlane`, `gatherFacts`, `doctorReport`; `src/config/installTls.ts` — `installCertificate`, `installCertPath`, `installAddress`

### Report a problem left a runner's address, a folder or a public IP address in the issue
- **Check:** the review panel or the filed issue shows `someone@laptop`, `ssh://…`, `/srv/…`, `/home/<someone else>/…` or a public IP address as written.
- **Cause:** the masking knew each host's label and not its address, needed a dot to read `user@host` as one, and masked only the home and backup folders and private IPs, though the panel said paths and addresses were masked.
- **Fix:** upgrade. Open reports are masked again as they leave, so a draft made earlier is covered. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. `docs/field-reports.md` lists what is masked and what is not.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `redactForPublic`, `endpointIdentity`; `src/orchestrator/diagnostics/problemReports.ts` — `reportRedaction`

### Report a problem left the rest of a path, a name or a password in the issue
- **Check:** the review panel or the filed issue shows the end of a path after a mask (`{path}Иванов/семья/x`, `~/<path> Family/taxes`, from a path with an accent, another script, a space or an apostrophe), `C:\Users\…` or `//nas/…`, `/etc/letsencrypt/live/<domain>/…`, part of a member's name, an account username in another case, `Connection closed by <machine> port 22`, an email with an accent or written `%40`, a phone number, or `--password x`, curl's `-u` with a password, `Cookie: …`, `/?claim=…` or `/join/…`.
- **Cause:** the path rules used ASCII `\w`, so they cut a path at its first unexpected character. Spaces were understood in one word only. System folders were kept by top level. The name, ssh and credential rules knew only some of the ways these are written.
- **Fix:** upgrade, then read the draft through. Open reports are masked again as they leave, so a draft made earlier is covered. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. Free text can never be fully safe: `docs/field-reports.md` lists what is not masked.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `redactForPublic`, `maskPaths`, `judgePath`, `maskAddress`, `maskName`, `maskSshWords`, `maskCredentialForms`, `maskPeople`; `src/orchestrator/diagnostics/problemReports.ts` — `reportRedaction`

### Report a problem left a private key's body, a folder after a port or an O'Brien in the issue
- **Check:** the review panel or the filed issue shows the lines of a `-----BEGIN …` block; a folder after a masked machine and a port (`https://{host}:8443/…`); a personal tail on a system folder (`/etc/ssl/certs/<domain>.pem`, `/proc/1/root/home/<someone>/…`, `/usr/share/<Family Name>/…`); `~/hatchabot/<Family>/…`, `/app/<Family>/…` or `~/.ssh/id_<name>`; `-v/srv/…`, `%APPDATA%\…` or `$PWD/…`; a member's name of 2-letter parts or with an apostrophe (`Bo Li`, `O'Brien`); a name after `%20`; or `pass=123456`, `DB_PASS=…`, `PASS: …` or `password 123456`.
- **Cause:** the key rule caught only runs of 40 characters, and `+` or `/` in base64 break a run. A port's last digit read as a letter, so no path could start after it. A system folder was kept with whatever followed it. The name and credential rules knew only some of the shapes.
- **Fix:** upgrade, then read the draft through. Open reports are masked again as they leave. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. A key that was in a filed issue is no longer secret: replace it. `docs/field-reports.md` lists what is masked and what is not.
- **Fixed in:** `v2.173.0`
- **Code:** `src/domain/redact.ts` — `maskKeyMaterial`; `src/orchestrator/diagnostics/problemReport.ts` — `judgePath`, `maskPaths`, `maskPeople`, `maskWords`, `maskCredentialForms`

### Report a problem left part of a password in JSON, a Ruby hash or a PuTTY key file in the issue
- **Check:** the review panel or the filed issue shows the rest of a value after `***` in a quoted field (`{"pass":"***"b…"}`, from a value with a `\"` in it), or a value kept whole after an escaped name (`\"password\":\"…` cut off, `\"token\":123456`), after mixed quoting (`\"pass":"…"`), after `:password =>` or `password =>`, after `TOKEN2=`, `API_KEY_2=` or `SECRET_KEY_BASE=`, after a camelCase, PascalCase or mixed-case name (`dbPass`, `DbPass`, `sshKey`, `Garden_Key`, `pw`), after a shell's `'…\'` before another setting, in curly quotes (also after an apostrophe inside them: `‘O’Brien…’`) or after a fullwidth colon, after a logfmt `\"` (`token="…\" …"`), in Docker's `"auth"`, after a lowercase `bearer`, the rest of `mysql -p'… …'`, a short `glpat-…` or `hf_…`, or the lines of a `.ppk` key file (`PuTTY-User-Key-File-…`, `Private-Lines:`), also with a prefix on each line.
- **Cause:** the quoted-field rule ended a value at the first quote it met, even an escaped one, needed a closing quote and quotes of the same kind, took a curly `’` that is also an apostrophe as the end, and did not know Ruby's `=>` after a bare name. A setting name had to end in the credential word, and a pass or key name needed a separator. A PuTTY key file has no `BEGIN` line, so the key rules never saw it whole.
- **Fix:** upgrade, then read the draft through. Open reports are masked again as they leave. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. A password or key that was in a filed issue is no longer secret: change it. `docs/field-reports.md` lists what is masked and what is not.
- **Fixed in:** `v2.174.0`
- **Code:** `src/domain/redact.ts` — `quotedFieldMasker`, `redactCredentialFields`, `isArrowCode`, `maskKeyMaterial`, `maskPuttyKeys`; `src/orchestrator/diagnostics/problemReport.ts` — `maskCredentialForms`, `maskQuotedPassAndKey`, `maskDockerAuth`

### Report a problem left the rest of a path after a token's name, a JSON path or a short Hugging Face token in the issue, or masked a log's message
- **Check:** the review panel or the filed issue shows the rest of a path after `***` (`token: *** Family/x.pdf`, also from the agent's log or a recent failure's details); the rest of a folder after a `*` in its name (`{path}*Family/x.pdf`); a path in a JSON string (`"\/srv\/<Family>\/x.pdf"`, `"path=\/srv\/…"`, with `\u` escapes), stuck to `-v` as a drive (`-vD:\<Family>`), in a query after `~%2F` or encoded twice (`%252F`), or the rest of a mount's source after a space (`--mount "type=bind,source={path} Family/x,target=/data"`); a `hf_…` token of 20 to 39 lowercase letters; or a user's name in `groups=…,1000(<user>)`. Or the other way: a log line with a file's path, a colon and a message reads `{path}` alone, when the message named a file (`/srv/data/x.conf: permission denied while saving backup.tar`).
- **Cause:** the credential rules end a value at a space, and the path masks then found no path start in what was left; the agent's log and a failure's details were masked that way before the report's own masks read them. A `*`, a JSON string's escapes, a drive after a one-letter option and `~%2F` were not where a path could go on or start. A mount's source ended at its space. The short `hf_` rule asked for a capital or a digit. `id`'s list of groups was not read as naming a user. After a path, a later word that looked like a file took the line with it, even after the file's own name, a colon and a message.
- **Fix:** upgrade, then read the draft through. Open reports are masked again as they leave, and what an older draft kept after a credential's `***` (`*** Family/x.pdf`) goes then. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. A token that was in a filed issue is no longer secret: replace it. A bare `|`, `;`, `<` or `>` in a folder's name and an everyday part of a name written in capitals alone (`BROWN`) are still not masked, on purpose: `docs/field-reports.md` says why (an escaped one, and one in a person's name field, are since HB-1997).
- **Fixed in:** `v2.211.0` (HB-0497 and HB-0499)
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `maskCredentialPaths`, `fragmentEnd`, `redactReportSecrets`, `readPath`, `proseAfter`, `starJoiner`, `pieceEnd`, `afterSpace`, `maskMountSources`, `maskJsonStrings`, `writtenAs`, `quotedPathShown`, `maskQueryValue`, `maskUsers`; `src/orchestrator/diagnostics/problemReports.ts` — `reportFacts`; `src/domain/redact.ts` — `CREDENTIAL_RULES`, `redactCredentialFields`, `valueWrapping`

### Report a problem left a UNC or file-URL path, an escaped `;` in a folder or a surname in a name field in the issue, or masked a quoted log message
- **Check:** the review panel or the filed issue shows a share after an option (`-I\\nas\<Family>\…`, `-I\\a\<Family>\…`), a folder after a file URL's drive (`file:///C:/<Family>…`, or a drive letter left as `{path}:/…`), the rest of a folder after an escaped `\;` (`{path};<Family>/photos`, `{path};b\ <Family>/x`), a member's everyday-word name in capitals in a name field (`surname=BROWN`), the rest of a folder after a `*` that ends a word (`{path}* Family/x.pdf`), or lowercase words with a file after a file's name and a colon (`{path}: the <family> tax returns.pdf`). Or the other way: a quoted log message reads `"{path}"` alone (`{"message":"/srv/x.conf: permission denied …"}`), or an extension in capitals (`x.CONF:`) took the message.
- **Cause:** the path leads after an option and in a file URL did not know a share or a drive; a `\;` ended a folder like a bare `;`; capitals in a name stayed wherever they were; any common word after `file.ext: ` read as a log's message, and between quotes the whole of it was the path.
- **Fix:** upgrade, then read the draft through. Open reports are masked again as they leave. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. `docs/field-reports.md` lists what is masked and what is not.
- **Fixed in:** `v2.211.0` (HB-1997, HB-1998, HB-2004)
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `readPath`, `maskPaths`, `maskedPath`, `globStart`, `colonRead`, `escapedAt`, `escapeJoins`, `starJoiner`, `pieceEnd`, `proseAfter`, `ARTICLE_ENDS`, `messageColon`, `allProse`, `maskQuotedPath`, `PATH_FIELD`, `maskCredentialPaths`, `maskPeople`, `PERSON_FIELD`, `boundInput`

### Report a problem left a given name or a folder after `File:///C:/` or `SMB://` in the issue
- **Check:** the review panel or the filed issue shows the second part of a member's name in a quoted name field (`displayName="{name}, ROSE"`, `{"displayName":"{name} \"alias\", ROSE"}`, `displayName: 'O''BROWN, ROSE'`) or in a YAML one (`displayName: {name}, ROSE`), or masks a word in the next setting (`surname={name} status={name}` for a member called Will); shows the folder after a file URL or a share written in capitals (`File:///C:/<Family>`, `FILE:/C:/<Family>`, `SMB://nas/<Family>`) or after `file://localhost/C:`; or shows lowercase words after an error word and before a file (`{path}: expected <family> photos.zip`, `{path}: failed <family> photos.zip` after an extension in capitals).
- **Cause:** a person's name field ended at a comma or an escaped quote even inside its quotes, at a comma after a colon, and an unquoted one ran on into the next setting; a URL's scheme was matched only in lowercase, and a file URL's drive only after two or three slashes; and wave 6's longer list of error words and extensions in capitals ended a path before a message, where main had taken the folder whole. A field named for a message has no rule of its own: there too a message starts only with main's words in lowercase, after a lowercase extension.
- **Fix:** upgrade, then read the draft through. Open reports are masked again as they leave. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. `docs/field-reports.md` lists what is masked and what is not.
- **Fixed in:** `v2.211.0` (HB-2019, HB-2021)
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `PERSON_FIELD`, `quotedValueEnd`, `assignmentAt`, `personValueEnd`, `maskPersonFields`, `PATH_START`, `FILE_DRIVE`, `pathView`, `maskedCore`, `ERROR_WORDS`, `ENDS_IN_FILE`, `proseAfter`, `messageColon`, `maskQuotedPath`

### Report a problem left a short password after a spaced `=` or `:`, under a YAML block's name or in pieces after `--password`
- **Check:** the review panel or the filed issue shows a value after a separator with spaces around it (`PASSWORD= plum`, `password : plum`, `Uid=garden;PWD= plum;`); the lines under a credential's YAML block (`password: |` or `password:` and the indented lines below, also written inside a failure's details as `password: ***  plum\n  pie`); or the rest of a shell word after `--password` or `--token` (`--password ***'second'`, `***"tart"`, `*** pie` from `plum\ pie`, `*** ef gh"` from an escaped quote, `--password ***"plum pie\""` in a JSON string).
- **Cause:** the setting rules read a separator one way only (no space before `=`, none before `:`), a block's value only on the name's line, and an option's value one quoted piece long, ending at an escaped quote.
- **Fix:** upgrade, then read the draft through. A last pass now reads these layouts on what the other rules give as a draft leaves (the review panel, the link and the file), and only adds masks, so a draft made earlier is covered too. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. A password that was in a filed issue is no longer secret: change it. `docs/field-reports.md` lists what is masked, what it costs (the word after a masked option goes too, an option's quoted value in a failure's details takes every later field on its line, the error message too, and indented lines under a credential's line go) and what is not.
- **Fixed in:** `v2.211.0` (HB-1996, HB-2048)
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `redactForView`, `maskCredentialLayouts`, `maskOptionWords`, `maskSpacedSettings`, `spacedValueGoes`, `maskCredentialBlocks`, `maskWrittenBlocks`, `wordReader`, `escapedSpaces`, `levelQuotes`; `src/orchestrator/diagnostics/problemReports.ts` — `reportView`

### Report a problem left the rest of a password after an escaped space, in a YAML line, after an open or escaped quote, or a second password on the same line
- **Check:** the review panel or the filed issue shows a word after a setting's mask (`PASSWORD=*** pie` from `plum\ pie`, `password=*** <word>` where a folder with a space and a second `password:` stood, `password=*** : <word>`); the rest of a YAML line after a credential's mask (`password: *** pie garden`); a quoted value never closed on its line (`PASSWORD="<value>`, `token: '<value>`) or the next lines of a YAML value quoted over lines, or of one on the line below its name; a value after the mask and a quote in a failure's details (`password=***"<value>\""`); a value in braces (`PASSWORD= {<value>}`); or the word after an option written right after `;`, `|`, `)` or a written `\n`, or after `--password\t` in a JSON string.
- **Cause:** the setting rules read a value up to a space, a backslash, an escaped quote or a written tab, and wait for a quote's close; the mask of a folder with a space could take the next setting's name; any word in braces was taken for one of the report's own masks; and the option rule wanted a space, a quote or `(` before `--password` and a real space or tab after it.
- **Fix:** upgrade, then read the draft through. The last pass reads these too as a draft leaves (the review panel, the link and the file), and only adds masks, so a draft made earlier is covered. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. A password that was in a filed issue is no longer secret: change it. `docs/field-reports.md` lists what is masked, what it costs (the word after a setting's mask, in quotes too, goes unless it is a sentence's word, an option, a setting, a key or a comment; a YAML line's words go to its end; a value cut at an escaped quote in a failure's details takes the rest of that string) and what is not (a value of three words or more after a name in the middle of a line, a second word that is a sentence's word, a value in braces shaped like the report's own masks).
- **Fixed in:** `v2.211.0` (HB-2049, HB-2050, HB-2060, HB-2063, HB-2064, HB-2066)
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `maskCredentialLayouts`, `layoutSteps`, `maskIndentedWrittenSettings`, `maskSettingTails`, `settingBefore`, `lineItStarts`, `yamlValueEnd`, `beforeWrittenBreak`, `quotedMask`, `backslashesBefore`, `stringCaps`, `wholeEscapes`, `CLOSE_BELOW_LINES`, `REPORT_LINE`, `maskMoreOptions`, `MORE_OPTION`, `starsKeepingBreaks`, `RULES_MASK`, `isRulesMask`, `noRulesValue`

### Report a problem left a name in escaped JSON or a YAML block, the rest of a path field's folder, or a second path joined to a first in the issue
- **Check:** the review panel or the filed issue shows a member's everyday-word name in capitals in a name field inside escaped JSON (`{\"displayName\":\"BROWN, ROSE\"}`) or under a YAML block (`displayName: |` with `BROWN, ROSE` on the next line); a path field's value cut short, with words after the mask: after an apostrophe (`{"error_path":"{path} autumn collection"}`), after a file's or share's address (`{"path":"file://{path} art club"}`), or a message kept in a path field whose value was far from its name or escaped (`"error_path":      "{path}: failed <family> photos.zip"`, `{"error_path":"\/srv\/…"}`); a long word of escaped separators shown whole or cut (`/srv/a\;b\;b…`, `{path};b\;b…`); or the rest of a second path stuck to a first (`{path}:/<Folder>`, `file://{path}://nas/<Folder>`).
- **Cause:** a person's name field was looked for only with plain quotes and a value on its own line; a path field's name was looked for in the 40 characters before its value, on one line, and never for a JSON string judged on its own; a quoted path ended at any quote, and a file's address was no quoted path; the look past an escaped separator stopped at 256 characters; and a path's run went on into a second path's drive or scheme after a `,` `)` `]` `}` `&` `=` or `+`, and stopped at its colon.
- **Fix:** upgrade, then read the draft through. Open reports are masked again as they leave. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. `docs/field-reports.md` lists what is masked and what is not.
- **Fixed in:** `v2.211.0` (HB-2024)
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `PERSON_FIELD`, `quotedValueEnd`, `blockBelow`, `BLOCK_REST`, `maskPersonFields`, `PATH_FIELD`, `pathFieldBefore`, `FIELD_PATH_START`, `maskPathFields`, `pathValueShown`, `fieldValueShown`, `maskJsonStrings`, `maskQuotedPath`, `escapeJoins`, `starJoiner`, `joinedLead`, `PATH_JOINERS`, `readPath`

### Report a problem left the rest of a second path after a mask, a drive inside a kept path, or an escaped file address in the issue
- **Check:** the review panel or the filed issue shows a folder after a mask and a colon (`{path}:/<Folder> Family)`, `{path}:\<Folder>`, `"{path}:/<Folder> family"`, `***:/<Folder>`, `***}://nas/<Folder>`, `{user}@{host}:/<Folder>`); a drive, a share or a home folder inside a route or a folder that stays (`/v1/x(C:/<Folder>)`, `~/.npm/x(smb://nas/<Folder>)`, `/v1/x(~/<Folder>)`, `/v1/x(\\{host}\<Folder>)`, `/v1/x(~{user}/<Folder>)`); or an address with escaped slashes (`file:\/\/\/C:\/<Folder>…`, `sftp:\/\/[{private-ip}]:22\/<Folder>\/…`, `file:\/\/nas:8080\/C:\/<Folder>`).
- **Cause:** the rules read a path up to a colon they cannot read, so a second path joined to a first by a bracket, a space and a bracket or a quote lost its drive or its scheme to the first one's mask (or to a credential's); a path they kept was not read inside for another (and a share's machine or a home's user masked after that read left no lead to find); and escaped slashes started a path only in a JSON string.
- **Fix:** upgrade, then read the draft through. A last pass for paths now masks these as a draft leaves (the review panel, the link, the file and the list's titles), and only writes `{path}`, so a draft made earlier is covered too; a written line break or tab ends what it reads (a log's message after `{path}:/x\n` stays), and it never takes the backslash of an escaped quote or reads a quoted value into the next JSON field, so a JSON line stays JSON. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. `docs/field-reports.md` lists what is masked, what it costs (a lone folder after a mask and a colon goes, but a docker volume's container side stays; a drive inside a path that stays goes; the words up to a closing quote go; capitalized words after a second path go, as after any path) and what is not (a drive's folder read as a system folder, lowercase words after a second path with no quotes round it, a path of slashes joined to one that stays).
- **Fixed in:** `v2.211.0` (HB-2036, HB-2037, HB-2059)
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `lastPass`, `maskSkippedPaths`, `leftoverLead`, `writtenBreak`, `keepEscapes`, `quoteDepth`, `outerQuotes`, `escapesCut`, `maskAround`, `leadAcross`, `stretchIn`, `rawAt`, `addressBody`, `schemeView`, `escapedAddressRun`, `escapedAddressEnd`, `quoteCloses`, `volumeItems`, `volumesAfter`, `readPath`; `src/orchestrator/diagnostics/problemReports.ts` — `reportView`

### Report a problem showed the later lines of a path key's value in the issue
- **Check:** in the review panel or the filed issue, a key named for a path (`path:`, `dest:`, `mount:`, `source:` and the like) has its value over more lines (after `>`, continued below, below the bare key, or in quotes over lines), and the first line is masked or kept but a later one shows a folder or a name (`path: >-` / `  {path}` / `  <Folder> Family/x.pdf`).
- **Cause:** the rules read a path key's value one line at a time, so the lines after the first were read as text of their own.
- **Fix:** upgrade, then read the draft through. A last pass now reads such a value's lines as one, as the rules read it on the key's line, and masks each line's part; a line below goes with it only when the read takes it whole or reaches a word on it with a separator or a file's ending, and never a line that starts like a log's (`KeyError: 'a'`, `Traceback (most recent call last)`, `Permission denied`), as a draft leaves (the review panel, the link, the file and the list's titles), so a draft made earlier is covered too. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. Under `|` each line is still its own value, and a value that starts with a relative path is not read (`docs/field-reports.md`, "Not masked").
- **Fixed in:** `v2.211.0` (HB-2037, HB-2050)
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `lastPass`, `maskPathKeyBlocks`, `valueBegins`, `lineBounds`, `startsLikeLog`, `holdsPathWord`, `pathValueShown`, `readPath`, `afterSpace`

### Report a problem turned a log line into {path}, or masked everyday words as names
- **Check:** a title or log line with a path in it reads `{path}` alone with no second path or file named later on the line, or the sentence after a path is gone. Or ordinary words show as masks: `it {user} fail` for a user named will, `the {name} bot` for a member named Telegram User, `{name}-10-05` for a member named Alex 2026, `github.{name}` for a member whose name is an email address. Or `tcp` shows as `{host}` after a runner was added at `tcp://:2375`; or `openssl-1.1.1-8.el8.noarch` or `config.local` as `{host}`, a list of numbers as `{phone}`, or `-p3306:3306` as `-p***`.
- **Cause:** after a space, a path took capitalized words with no limit, and plain words up to one that looked like a file. Usernames and the parts of a member's free-text name were masked in any case, whatever the word. `endpointIdentity` read a scheme as the host when an address had none.
- **Fix:** upgrade: with nothing later on the line that looks like a path or a file, the path stops at a log word, a label or a common word in lowercase. Everyday words alone go only as written, and these forms stay. A username that is a very common word (will, max) is masked in lowercase only where the line says it is a user, so read the draft for one written in passing. A sentence that names a second path is still masked with the first, on purpose: edit it back if the words matter.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `afterSpace`, `maskUsers`, `maskPeople`, `maskName`, `endpointIdentity`

### Report a problem left a folder's name, a whole member's name or a username in the issue after a log word or an everyday word
- **Check:** the review panel or the filed issue shows the rest of a folder after `{path}` (`{path} Denied Claims/x.pdf`, `~/{path} to Paris/IMG_0001.jpg`, `PWD=*** Family/taxes`), a member's name in lowercase (`will page`, `rose brown`, `alma rocky`), a username in `Failed password for bob from …`, `sudo: bob :`, `-rw------- 1 bob bob`, `chown bob:bob` or `USER=WILL`, a folder after `http://{name}:8080/`, a path in a query (`/v1/files?path=/srv/…`), a personal tail on a shared or library folder (`/usr/share/nginx/html/Family/…`, `/usr/lib/smith/JaneRoe.pdf`), or the lines of a cut-off key in a journal or a quote.
- **Cause:** masking was made less eager to save words, and that left these: a log word or a common word ended a path even with a `/` later on the line, a name whose parts were all on the everyday list went only as written, and every username on that list only where the line said user. `PWD=` was read as a password, so its mask stopped at a space and no path was left to find.
- **Fix:** upgrade, then read the draft through. Open reports are masked again as they leave. An issue already filed stays as it was: edit it on GitHub, or ask for it to be deleted. The rule now is that a leak is worse than a lost word: a later word with a `/` or a file ending takes everything before it with the path, a whole name goes in any case, and a sentence can lose words to a mask. `docs/field-reports.md` lists what is masked and what is not.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `afterSpace`, `maskPeople`, `isDefaultName`, `maskUsers`, `systemKeep`, `maskQueryValue`, `maskSshWords`; `src/domain/redact.ts` — `isShellFolder`, `keyRunEnd`, `isKeyLine`

### Report a problem masked plain words: "{user} rebuild on {user} fails", or a stack trace path as {path}
- **Check:** words like `docker`, `ubuntu`, `git`, `server` or `runner` show as `{user}` or `{host}` in a report, and the runner's address has that word as its user or host. An edit does not bring them back. Or `/app/dist/index.js`, `/tmp/a/b`, `/home/node/.openclaw/x`, `app.get('/join/:code')`, or a package or image with its version or digest after an @, show as a mask.
- **Cause:** a runner's user and host label were masked as words in any case from 6 letters, with only `root` and `admin` spared. The path and address rules took container paths, route patterns and an @ before a version for private ones.
- **Fix:** upgrade: generic words are never treated as names, and these forms stay. Check what remains is what you meant to send.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `maskWords`, `judgePath`, `maskAddress`

### Report a problem left a Telegram bot's token inside its web address in the issue

- **Symptom:** a draft, a log line or an agent's timeline shows `https://api.telegram.org/bot…` or `/file/bot…` with the bot's token after `bot`; or a shared copy that holds such an address says nothing of "things that look like passwords or keys".
- **Check:** the version is `v2.211.1` or older, and the bot is not one of the report's own agents' (those are masked by their value).
- **Cause:** the rule for a bot's token wanted a break between words before its number, and there is none between `bot` and the number.
- **Fix:** upgrade: the token is `***` there too, in drafts kept before as well. If an issue already shows one, revoke it with @BotFather (/revoke), then give the agent the new one.
- **Fixed in:** `v2.212.0` (HB-2166).
- **Code:** `src/domain/redact.ts` — `CREDENTIAL_RULES`; `src/domain/personalData.ts` — `scanPersonalData`.

### Report a problem left a key written after "API key:" in the issue

- **Symptom:** a draft shows `API key: …` or `Secret key: …` with the key after it, in the agent's log or in your own words; `API key …` with no colon is masked.
- **Check:** the version is `v2.211.1` or older, and the key has under 40 characters (a longer one, or one that starts with `sk-`, is masked by its shape).
- **Cause:** the rule for a key after its name in plain words wanted a space there, and the rules for a setting want the name in one piece (`api_key:`).
- **Fix:** upgrade: a value with a letter and a digit goes after a colon or an equals sign too, also after `Access key:`, `Private key:` and the like. If an issue already shows a key, replace the key at its provider: editing the issue does not take it back.
- **Fixed in:** `v2.212.0` (HB-2165).
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `maskCredentialForms`.

### Report a problem answers 500 on every draft after a runner was added
- **Check:** `GET`, `POST` or `PATCH` on `/v1/problem-reports` answers 500 with `URI malformed`, and a runner's address has a bad `%` in its user: `tcp://a%ZZ@host:2376`.
- **Cause:** `endpointIdentity` decoded the user outside its `try`, and `reportRedaction` reads every runner row.
- **Fix:** upgrade. Before that, remove the row or correct the address.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `endpointIdentity`; `src/orchestrator/diagnostics/problemReports.ts` — `reportRedaction`

### The server stops answering for seconds while a report is saved or opened
- **Check:** other requests stall while a long report draft is saved or opened, and the draft has a very long run like `a.a.a.a…`, a long dotted name or a dump of hyphenated text.
- **Cause:** the address rules started again at every `.` of a run, so masking took about 17 s on 60,000 characters, on the server's one thread. Each `GET` of that draft masked it again.
- **Fix:** upgrade. Masking is now one pass over the text.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `redactForPublic`, `maskAddress`, `maskName`

### Opening a report's draft takes a second or more when what it says has a long run of dots or commas
- **Check:** the review panel of one draft opens slowly, and other requests wait meanwhile; the draft's text has a long run of dots, commas, colons or semicolons (`........`, `. . . .`) somewhere after its first word, as a pasted log's or a diagram's can.
- **Cause:** a draft is compared with the playbook's known problems each time it is opened, and the end of its text was trimmed of punctuation by a pattern tried again from each character of such a run, reading to the run's end every time: 16,000 dots took 0.3 s, and an edited draft of 60,000 several seconds, on the server's one thread.
- **Fix:** upgrade. The end is now trimmed in one walk back; the known problems found are the same.
- **Fixed in:** `v2.211.0` (HB-2073).
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `knownProblems`, `knownNorm`, `KNOWN_EDGE`

### A report's text has gaps: "open failed" where a path was
- **Check:** a filed issue reads "open failed for at on", and in the review panel or the saved file the same text has `<path>`, `<email>` or `<ip>`.
- **Cause:** outside a code fence, GitHub's markdown takes `<path>` for an HTML tag and drops it. Nothing private went out, but the report lost its meaning.
- **Fix:** upgrade: the masks are `{path}`, `{email}` and so on, and an open draft moves to them as it leaves.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `redactForPublic`

### Rootless Docker: a restore says the archive "could not be read", or a set is incomplete because "docker wrote the archive as uid N"
- **Check:** `ls -ln <backup-dir>/<date>/` shows `.tgz` files owned by a large uid (a sub-uid such as 100999) with mode 600, and `cat` on one says "Permission denied". `hatchabot doctor` says rootless. From the fix on, a run that hits this names the volume, says the uid, and the set reads incomplete.
- **Cause:** the backup ran the archive step as root in a container and chowned the file to this user's uid. Under a rootless daemon, root in the container already is this user, and that uid inside maps to a sub-uid, so the archive became unreadable while the run still counted it.
- **Fix:** upgrade: under a rootless daemon there is no chown now, and an archive this user cannot read makes the set incomplete, so older sets are not pruned. To repair an older set, from the same user: `docker run --rm --user root -v <backup-dir>/<date>:/d hatchabot-runtime:latest chown -R 0:0 /d`. A daemon remapped another way (`userns-remap`) still shows the message: it has no such repair from this script.
- **Fixed in:** `v2.173.0`
- **Code:** `scripts/backup-volumes.sh` — `ROOTLESS`, `hand_over`

### A restored database is not the backup: it has newer rows, or a mix, after copying `hatchabot.sqlite` over the old one
- **Check:** before the first start after the restore, `ls data/` shows `hatchabot.sqlite-wal` beside the file you copied in. After it, the app shows changes from after the backup's date.
- **Cause:** the service stopped uncleanly (a crash, a kill, a stop that timed out, a full disk) and left a write-ahead file. Copying only the main file leaves it there, and SQLite replays it onto the restored file with no message. `integrity_check` still says ok.
- **Fix:** stop the service, then `rm -f data/hatchabot.sqlite-wal data/hatchabot.sqlite-shm` and copy the set's `hatchabot.sqlite` over again (README, "Restoring from backup"). The older README steps left this out.
- **Fixed in:** `v2.173.0`
- **Code:** `README.md` — "Restoring from backup"

### `HATCHABOT_BACKUP_KEEP_DAYS`: every nightly set is incomplete with a `find` error, or sets vanish after a day
- **Check:** the setting in `.env` is not a plain whole number above 0: `14d` gave "invalid argument … to `-mtime'" at the end of each run, and nothing was pruned; `0` removed each set after about a day apart from each agent's newest copy, while Settings → Backups said 14.
- **Cause:** the panel read the setting with a check of its own, and the script used it as written.
- **Fix:** upgrade, or set a whole number of days. Now both read anything else as 14 and the run says so. There is no "keep forever" value.
- **Fixed in:** `v2.173.0`
- **Code:** `scripts/backup-volumes.sh` — `KEEP_DAYS`; `src/orchestrator/backups/backupFiles.ts` — `keepDays`

### A morning's complete backup reads incomplete after "Back up now" was cut off, and today's set drops from an agent's restore choices
- **Check:** the day's `backup-status.json` says `incomplete` with a short `captured` list, while the set folder still holds every `<volume>.tgz`, and the guided restore offers yesterday for agents the second run did not reach.
- **Cause:** each run wrote its own record over the day's, listing only what it captured itself, though the earlier run's archives stayed whole.
- **Fix:** upgrade, and the next run of the day carries over what the earlier run wrote whole. Yesterday's set is still good meanwhile, and a `<volume>.tgz` in a set is always whole: a run that ends well marks the set complete again.
- **Fixed in:** `v2.173.0`
- **Code:** `scripts/backup-volumes.sh` — `earlier_captured`, `add_captured`


### An agent's Recovery row offers yesterday's backup, though a run this morning took it whole and a later run failed on it
- **Check:** today's `backup-status.json` names the agent's volume in both `captured` and `failedVolumes`, and its `<volume>.tgz` is in the set.
- **Cause:** a later run of the same day that fails on a volume keeps the earlier run's whole archive (one is replaced only by renaming a whole one over it) and names the volume in both lists. Before v2.178.0 readiness and the guided restore read "failed" first and offered an older day.
- **Fix:** upgrade. The morning's archive was there all along, and a run that ends well marks the set complete again.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/backups/recoveryReadiness.ts` — `usableFor`

### `hatchabot upgrade vX.Y.Z` failed, and since then the machine stays put: "Pinned to" a release it never got
- **Check:** `cat <install>/data/channel` names a version that `hatchabot doctor` does not show as running; the channel timer's log is quiet; with public access on, the automatic-upgrades safeguard is off.
- **Cause:** a version named by hand was written as a pin before anything checked it: a mistyped version on a bundle install, a tree with local changes, or a busy upgrade lock left the pin behind. A pinned upgrade SIGKILLed or cut by a power failure could also leave one: the timer repaired the swap, could not get the release, and then found nothing more to do.
- **Fix:** `hatchabot upgrade stable` follows the channel again. Now a version with no release is refused with exit 2, and a pin is written only once the release is confirmed, and taken back if the upgrade does not finish. What the pin replaced is noted first in `~/.local/state/hatchabot/upgrade-*.pin`: after a kill, the next tick puts the earlier release back and tries the pinned one once. If it does not end up installed, the earlier channel comes back and the timer follows it; if it does, the pin stays. If what it replaced was a pin you made earlier, that pin comes back and stays, however many more tries the repair takes. A pin from a run of an older `upgrade.sh`, with no note and no `pins-recorded` line in its `.from` or `.swapping`, just comes off.
- **Fixed in:** `v2.173.0`
- **Code:** `scripts/upgrade.sh` — `pin_named`, `unpin`, `PIN_RECORD`, `PINS_RECORDED`; `scripts/follow-channel.sh` — `repair_due`

### First install: "unpacked" with no version, then setup fails, and a re-run says the folder "is not a Hatchabot install"
- **Check:** the output has an `mv` error before `unpacked: Hatchabot with its own Node  — nothing to compile`; the install folder is partial or holds only `data/`.
- **Cause:** a failed final move of the bundle (a full disk on a copy across filesystems, or no permission) was not checked, and the installer went on to set up.
- **Fix:** remove the partial folder (nothing is in it yet), free some space, then re-run the installer. It now moves the bundle in under a name beside the folder and renames it, so the folder is whole or absent, and stops with the reason.
- **Fixed in:** `v2.173.0`
- **Code:** `install.sh` — `install_bundle`

### The installer says the install folder "is not a Hatchabot install — move it aside", but it holds your `.env` and `data/`
- **Check:** `ls -a <install>` shows `.swapping` and `.prev-release`, and there is no `BUNDLE.json`.
- **Cause:** a bundle upgrade was killed in the swap, in the moment `BUNDLE.json` was aside, and the installer looked only for `BUNDLE.json`.
- **Fix:** do not move it aside. `hatchabot upgrade`, or the channel timer's next tick, or now the installer itself puts the previous release back and goes on.
- **Fixed in:** `v2.173.0`
- **Code:** `install.sh` — `MODE`; `scripts/upgrade.sh` — `restore_prev`

### Shared host: an upgrade fetched the runtime image, but the tenant's daemon still has the old one
- **Check:** `.env` sets `DOCKER_HOST`; `DOCKER_HOST=<that value> docker image inspect hatchabot-runtime:latest --format '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}'` shows the older OpenClaw.
- **Cause:** `upgrade.sh` and the channel timer do not read `.env`, so the image step used the default daemon.
- **Fix:** upgrade. Until then, `DOCKER_HOST=<that value> ./scripts/build-runtime-image.sh` in the install folder.
- **Fixed in:** `v2.173.0`
- **Code:** `scripts/upgrade.sh` — `DOCKER_HOST`

### A full disk reads as "No bundle for vX yet", or the installer goes on to "using the native install instead"
- **Check:** `df -h <install folder>` and `df -h /tmp` show little free. The upgrade's log repeats "No bundle for…", or a first install has tar's "No space left on device" just before it asks for git and build tools.
- **Cause:** any download failure read as no bundle yet, and any unpack failure on a first install as a bundle that cannot be used.
- **Fix:** free about 1 GB (`docker image prune`, `docker builder prune`, old backup sets; never `docker system prune`, which removes stopped agents' containers too), then try again. Each now says the disk is full, with the space free, and exits without going on to a heavier install. A folder beside the install that this user cannot write is said as that instead: fix its permissions.
- **Fixed in:** `v2.173.0`
- **Code:** `scripts/upgrade.sh` — `disk_full`, `no_stage`; `install.sh` — `install_bundle`, `bundle_room`

### A runner stays at "Permission denied" after pasting step 2, and pasting again does nothing
- **Check:** on the runner, `grep -c '' ~/.ssh/authorized_keys` is lower than you expect, and `grep 'agentclaw control-plane' ~/.ssh/authorized_keys` shows the key at the end of a line that starts with another key.
- **Cause:** the file did not end in a newline, so the snippet's `echo >>` put the key on the same line, where sshd read it as the old key's comment. A second paste found the text and added nothing.
- **Fix:** copy the snippet from a release with the fix and paste it again: it puts the key on its own line and splits off a key glued onto a complete earlier key line, keeping both. A line that has the key any other way (with `from=` or `command=` options, a longer comment, commented out) is the owner's: it stays as it is, nothing is added beside it, and the paste says `this key is already in`. If that line is why the key is refused, edit it by hand. If it says `could not write`, the file's whole text is beside it in `authorized_keys.agentclaw-new`: compare the two, keep the whole one, delete the copy and paste again. If it says `could not read`, the file's permissions keep this user out (sshd is kept out too): nothing was written and its mode was left alone, so `chmod 600 ~/.ssh/authorized_keys` and paste again.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `runnerSetupSnippet`

### Browsers and memory search stopped for agents on a runner after removing a spare row for it
- **Check:** Settings → Hosts lists, or listed, two rows for one machine (the same address twice, or a hostname and a tailnet address), and agents on the row that stayed lost their memory search or browser when the other row was removed.
- **Cause:** a row's removal checked only its own agents, then removed everything of Hatchabot's on that daemon, whose names are per machine rather than per row.
- **Fix:** rebuild the agents that lost them, which brings the memory search service back. Now the same address is refused, another address for the same daemon is warned about when it is added, and removing a row leaves the machine alone while another row points at it. Rows told apart only by a daemon's ID may be cloned machines that share one, so that removal says what to remove by hand if it really is another machine; the same address says nothing.
- **Fixed in:** `v2.173.0`
- **Code:** `src/api/machine/machineRoutes.ts` — `/v1/hosts`, `/v1/hosts/:id`; `src/orchestrator/machines/hosts.ts` — `rowsOnSameDaemon`, `addProblem`

### A runner added by an IPv6 address stays at "Permission denied"
- **Check:** its row's address is `ssh://…@[…]`. `grep -c agentclaw-runner ~/.ssh/config` on this machine has no block for it.
- **Cause:** the managed ssh block is written only for a hostname or IPv4 address, and such an address was saved without one, so ssh offered only the default keys.
- **Fix:** remove the row and add the machine by hostname or IPv4 address (a tailnet machine has both). Such an address is now refused when added.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `parseSshEndpoint`; `src/orchestrator/machines/hosts.ts` — `addProblem`; `src/api/machine/machineRoutes.ts` — `/v1/hosts`

### "I upgraded but nothing changed"
- **Symptom:** an upgrade says `… has local changes`, or ends with the old release still running.
- **Check:** `hatchabot doctor` prints "Checkout has local changes (…) — an upgrade refuses to go over them", or "Running vX, but the stable channel names vY". `git -C <install dir> status --short` lists the files: `??` is one the release does not have, such as a Mac's `.DS_Store` or an editor's `.env~`.
- **Cause:** a git-checkout install will not move over local edits, nor over a file that is not the release's, and an upgrade that was refused leaves the old release running. Up to v2.211.1 the advice was `git stash` alone, which leaves a file git does not track where it is, so the next try was refused as well.
- **Fix:** move each `??` file out of the folder (`mv -i <install dir>/<file> ~/`), put edits of the release's own files aside with `git -C <install dir> stash`, then `hatchabot upgrade`. The doctor prints the commands with the files' names. `.DS_Store` and editors' `~` copies no longer count. A bundle install has no checkout and never shows this.
- **Fixed in:** `v2.212.0` (HB-2191).
- **Code:** `src/doctor.ts` — `checkoutFacts`; `scripts/upgrade.sh`; `install.sh`

### Doctor said "hatchabot upgrade vX (keeps the channel)", and after running it upgrades stopped and the public address answers 503
- **Check:** `cat <install>/data/channel` prints a version rather than a channel, and `hatchabot doctor` says "Pinned to vX" or that the automatic-upgrades safeguard is off.
- **Cause:** a version named to `hatchabot upgrade` is a pin: the channel timer leaves the machine alone until a channel is named again. Before the fix, doctor compared the running release with the newest tag the machine had fetched, promoted or not, and offered that version with wording that said the channel stayed.
- **Fix:** `hatchabot upgrade stable` follows the channel again, and the safeguard passes on its next check. Doctor now compares with what the install's channel names and offers plain `hatchabot upgrade`.
- **Fixed in:** `v2.173.0`
- **Code:** `src/doctor.ts` — `checkoutFacts`, `doctorReport`

### macOS: setup says it installed the service, but Hatchabot never starts (the install folder's path has `&`, `<` or a quote in it)
- **Check:** `plutil -lint ~/Library/LaunchAgents/com.hatchabot.control-plane.plist` reports a parse error, and `launchctl list com.hatchabot.control-plane` finds nothing; the install folder's path has `&`, `<`, `>` or `"` in it (the backup job, `com.hatchabot.backup.plist`, is the same).
- **Cause:** setup-host.sh pasted the folder's path into the launchd files as it was, so an `&` made a file launchd cannot read, and a quote or `$` in the path broke the job's command.
- **Fix:** upgrade and run `./scripts/setup-host.sh` again (it keeps `.env`): the files are now written with the path escaped, and the job is given the folder as an argument. On older releases, move the install to a folder whose path has none of those characters.
- **Fixed in:** `v2.162.0`
- **Code:** `scripts/launchd-plist.sh` — `xml`; `scripts/setup-host.sh` — `launchd`

### An upgrade that took over an hour broke the install, or "Another upgrade … is running" never goes away
- **Check:** the upgrade's log shows two `Upgrading …` lines overlapping (a slow download, then the channel timer or a hand-run upgrade); or `ls ~/.local/state/hatchabot/upgrade-*.lock.d` exists while no upgrade runs, and its `owner` file names a process that `ps -p <pid>` no longer shows.
- **Cause:** the upgrade lock was judged by age alone: after an hour the next run removed it even though the first upgrade was still downloading, and both swapped the code at once.
- **Fix:** upgrade, then run `hatchabot upgrade` again if the tree was left mixed (the previous release is put back on failure). The lock now names its holder: a running upgrade keeps it however long it takes, and one whose holder is gone is cleared at once. A lock with no `owner` file is still cleared after an hour.
- **Fixed in:** `v2.162.0`
- **Code:** `scripts/upgrade-helpers.sh` — `lock_left_over`, `take_lock`

### Two upgrades ran at about the same time, and the install ended on the older release
- **Check:** the channel timer's log (`journalctl --user -u hatchabot-follow-channel`) or a hand-run upgrade shows `Upgrading vA → vB` where vA is older than the release another upgrade had just installed (for example `hatchabot upgrade latest` finished a moment before), and the install is now on vB.
- **Cause:** upgrade.sh read the installed release before it took the upgrade lock. A run that read it just before another upgrade finished went on from the old release, and its channel's older target took the machine backwards, though a channel never should.
- **Fix:** upgrade, then `hatchabot upgrade <the release or channel you want>` once. The installed release is now read under the lock, so the second run sees the newer release and leaves it.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/upgrade.sh` — `vernewer`; `scripts/upgrade-helpers.sh` — `take_lock`

### After an upgrade, agents still run the old OpenClaw version
- **Check:** `hatchabot doctor` "Runtime image: OpenClaw …" against the release notes; the agent's sheet shows "newer image available" or not.
- **Cause:** before v2.80.1, `hatchabot upgrade` updated only the app and never fetched the release's runtime image.
- **Fix:** upgrade; the upgrade now pulls the release's image and makes it the default. Then rebuild agents when convenient (memory is kept). `HATCHABOT_UPGRADE_IMAGE=0` skips the image step.
- **Fixed in:** `v2.80.1`
- **Code:** `scripts/upgrade.sh` — `HATCHABOT_UPGRADE_IMAGE`

### `hatchabot doctor`: "Runtime image hatchabot-runtime:latest is missing — agents cannot start"
- **Check:** `docker image ls hatchabot-runtime`, on the Docker the service runs on: since HB-1728 the doctor looks there (the docker context its start pinned, which its line `docker context "…", the service's` names), so add `--context <that name>` when the docker CLI's current context is another.
- **Cause:** the image was removed (a `docker system prune -a`, say) or never downloaded.
- **Fix:** `hatchabot upgrade-image`: it builds on the Docker the service runs on, and pulls the published image, building only if that fails. `./scripts/build-runtime-image.sh` in the install directory does the same, but on the docker CLI's current context, which after Docker Desktop opened on Linux is another one, and the doctor goes on saying the image is missing.
- **Fixed in:** — (the doctor's fix line names `hatchabot upgrade-image` since `v2.204.0`, HB-1728)
- **Code:** `src/doctor.ts` — `runtimeImage`, `doctorReport`; `src/cli.ts` — `upgrade-image`; `scripts/build-runtime-image.sh`

### After re-running setup, new agents still run an old OpenClaw, and setup said "Runtime image already present"
- **Check:** `docker image inspect hatchabot-runtime:latest --format '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}'` prints nothing (or `<no value>`): an old or hand-built image with no version label.
- **Cause:** setup compared versions only when the image had a version label; an unlabelled `:latest` was kept as it was.
- **Fix:** `./scripts/build-runtime-image.sh` in the install folder, then rebuild agents when convenient (memory is kept). Setup now counts an image with no version label as older than the release's default and fetches the default.
- **Fixed in:** `v2.169.0`
- **Code:** `scripts/setup-host.sh` — `HAVE`

### A shared-host tenant (its `.env` sets `DOCKER_HOST`): setup said "Runtime image already present", but agents cannot start for want of the image
- **Check:** `grep ^DOCKER_HOST= <install>/.env` names the tenant's daemon, and `DOCKER_HOST=<that value> docker image ls hatchabot-runtime` is empty, while plain `docker image ls hatchabot-runtime` lists it.
- **Cause:** setup wrote `DOCKER_HOST` into `.env` for the service but looked for (and would have fetched) the runtime image on the daemon of the shell it ran in, which already had one.
- **Fix:** in the install folder, `DOCKER_HOST=<that value> ./scripts/build-runtime-image.sh`. From v2.168.0 setup uses the `DOCKER_HOST` in `.env` (the last such line) for the image, and stops if that daemon does not answer.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/setup-host.sh` — `DOCKER_HOST`

### uninstall.sh says "The service runs from …, but this script is in …"
- **Check:** `grep WorkingDirectory ~/.config/systemd/user/hatchabot.service` names a different folder from the one you ran it in.
- **Cause:** the service belongs to another checkout. Uninstall now refuses rather than remove that other install's service and agents (before v2.153.0 it purged it).
- **Fix:** run `<that folder>/scripts/uninstall.sh`, or add `--installed`. To drop only the clone, `rm -rf` it.
- **Fixed in:** `v2.153.0`
- **Code:** `scripts/uninstall.sh` — `--installed`

### `uninstall.sh --installed --backups` removed the backups of the clone it was run from, and left the service install's
- **Check:** the service install's `.env` sets `HATCHABOT_BACKUP_DIR` to a relative folder (`backups`, not `/home/…/backups`).
- **Cause:** before v2.168.0 uninstall read a relative backup folder from the folder it was started in, not from the install it was removing; the server reads it from its own install folder.
- **Fix:** upgrade. Before that, give `HATCHABOT_BACKUP_DIR` as a full path, or run the service install's own `scripts/uninstall.sh` rather than `--installed`.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/uninstall.sh` — `BACKUP_DIR`

### `uninstall.sh --purge` on an install from before the rename says everything is gone, but its agents still run
- **Check:** `.env` sets `AGENTCLAW_DB` (or the database is `data/agentclaw.sqlite`), and `docker ps` still lists the agents.
- **Cause:** before v2.168.0 uninstall read only the `HATCHABOT_*` names and the new default database, so it found no agents, removed none, and deleted the `.env` that named the real database.
- **Fix:** upgrade, then run uninstall again. If the `.env` is already gone, put back `AGENTCLAW_DB=<the database>` in it first.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/uninstall.sh` — `AGENTCLAW_`; `src/config/legacyEnv.ts` — `applyLegacyEnv`

### `uninstall.sh --purge` says "Docker is not answering … Refusing to --purge", or "Docker stopped answering part-way"
- **Check:** `docker info` fails (the daemon is stopped, or this session is not in the `docker` group yet).
- **Cause:** a purge deletes the database and `.env`, the only record of which containers and volumes are this install's. Before v2.168.0 a Docker that did not answer read as "no agents": the purge deleted both, said everything was gone, and left the agents running.
- **Fix:** start Docker (or log in again for the group) and run uninstall again; nothing was removed. If Docker and its volumes are gone from the machine for good, delete the database and `.env` by hand.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/uninstall.sh` — `DOCKER_OK`, `DOCKER_LOST`

### `uninstall.sh --purge` says "Docker answered on …, and N of this install's M agents on this machine have neither a container nor a volume there", or that the docker client here cannot use the docker context Hatchabot's service pinned
- **Symptom:** `./scripts/uninstall.sh --purge` stops with exit 2 and "Refusing.", and nothing is removed. Either Docker answered but lacks some of the agents the database names on this machine (each missing one is listed by its container name; deleted agents and agents on a runner are not looked for), or a line before it says "The docker context "…" Hatchabot's service runs its agents on (…) is not in the docker client now (…)" (or that the record names no docker context name, or "cannot be read").
- **Check:** `docker context ls`, as the user Hatchabot runs as, lists the context the record names (`head -1 data/hatchabot.sqlite.docker-context`), and `docker --context <it> volume ls | grep hatchabot-` lists the agents' volumes there. The refusal names the Docker it asked: `DOCKER_HOST=…`, or a context.
- **Cause:** the agents are on a Docker this run did not ask. Docker Engine and Docker Desktop each keep their own containers and volumes, and each user has their own docker config: a purge run with `sudo`, or as another user, or after the context was removed, asks another Docker. Before HB-1728's review a purge read that as "no agents", deleted the database and `.env` (the only record of the agents, and the key to their data), and left their containers and volumes behind. A `DOCKER_CONTEXT` or `DOCKER_HOST` exported in the shell is not used: only `.env`'s, or the context the service's start pinned, as the service does.
- **Fix:** run it as the user Hatchabot runs as. If the agents are on another Docker than the record names, name it in `.env` (`DOCKER_CONTEXT=<a context of this client>`, or `DOCKER_HOST=…`) and run it again. If the agents are gone from this machine for good (or never started), `--purge-anyway` goes on with whatever Docker answers. A Docker that does not answer at all is still refused, even then (the entry above).
- **Fixed in:** `v2.204.0` (HB-1728). A purge that lost Docker part-way after removing every volume it listed says to run the next one with `--purge-anyway`, as that one finds none of them.
- **Code:** `scripts/uninstall.sh` — `--purge-anyway`, `agent_names` (`local`), `LOCAL_REFS`, `asked_docker`, `CONTEXT_STOPS`; `scripts/service-env.sh` — `service_docker_context`

### `uninstall.sh --purge` deleted other files in the folder that held a moved database
- **Check:** `.env` sets `HATCHABOT_DB` to a database in a shared folder whose path has `hatchabot-data` in it somewhere above (for example `…/hatchabot-data-old/shared/registry.sqlite`).
- **Cause:** before v2.168.0 uninstall took a whole folder as Hatchabot's own when `hatchabot-data` appeared anywhere in its path, and removed it with everything in it. Now only the install's `data/` or a folder named exactly `hatchabot-data` goes whole; anywhere else only the database files go.
- **Fix:** upgrade before purging an install whose database lives in a shared folder. Files already removed come back only from your own backups of that folder.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/uninstall.sh` — `*/hatchabot-data`

### `uninstall.sh` says "could NOT stop hatchabot.service … Stopping … failed", and the units it stopped before stay stopped
- **Symptom:** uninstall (with or without `--purge`) ends "Stopping … failed, so this went no further" (before the fix: "so nothing else was touched"), exit 1. The units or launchd jobs it stopped before the one that would not stop (the service itself among them, when another unit was the one stuck) stay stopped, though still installed: Hatchabot is down until they are started again.
- **Check:** `systemctl --user status hatchabot` (on a Mac, `launchctl list com.hatchabot.control-plane`) shows which is still running and which stopped; `journalctl --user -u <unit> -n 30` says why the stop failed.
- **Cause:** uninstall removes units, the CLI, the database and `.env` only once every unit is seen stopped. Before v2.168.0 a failed stop was ignored: the unit, the database and the key went while the service still ran on them, and it said Hatchabot was no longer running. Until the fix for HB-1964 the refusal did not say that the units before the stuck one had been stopped, nor how to start them again.
- **Fix:** on a release with the fix, the refusal lists each unit or job it stopped that systemd or launchd said was running before, with the command to start it again (`systemctl --user start <unit>`; on a Mac, `launchctl load <plist>`); run those to bring Hatchabot back, or stop the stuck one (`systemctl --user stop <unit>`; after a lost user session, log in again) and run uninstall again. A timer's service that was not running (the backup, a release follower) is not listed: its timer starts it, and started by hand it would run at once; nor is a unit or job you had stopped or unloaded before. One whose state systemd or launchd would not give is listed apart ("which it could not tell were running before"): start it only if it was. Before the fix: `systemctl --user start hatchabot.service` and each `hatchabot-*.timer` that `systemctl --user list-timers --all` shows inactive.
- **Fixed in:** `v2.168.0` (the stop is checked); — `v2.211.0` (HB-1964) (the stopped units are named, with how to start them).
- **Code:** `scripts/uninstall.sh` — `STILL_RUNNING`, `restart_commands`, `unsure_commands`

### After uninstalling one clone, the hbt or hatchabot command is gone for a second install on the same machine
- **Check:** `readlink -f "$(command -v hatchabot)"` names a folder other than the one you uninstalled, or `command -v hbt` finds nothing.
- **Cause:** before v2.168.0 uninstall removed any `hbt` link that led to a Hatchabot CLI, and always ran `npm unlink -g hatchabot`, whichever install they ran. Now it removes only the ones that lead to the install it removes, and says when it keeps one that runs a different install.
- **Fix:** run `./scripts/link-cli.sh` in the install that should own the commands.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/uninstall.sh` — `HBT`; `scripts/link-cli.sh`

### After `uninstall.sh --purge`, an agent on a runner is still running there (or: uninstall.sh says "These agents run on another machine (a runner)")
- **Check:** on the runner (the machine named in the app's Hosts), `docker ps -a` lists the agent's container and its `-vol` volume, while this machine's install is gone.
- **Cause:** uninstall.sh asks only this machine's Docker. An agent on a runner lives on that machine's daemon, so a purge never stopped it, then deleted the only record of it and the key to its data, and said every agent was gone.
- **Fix:** before purging, delete such agents in the app (or move them to this machine). From v2.168.0 `--purge` refuses while the database names agents on a runner, and lists them; `--purge --forget-runners` goes on and leaves them running there. One already forgotten: on the runner, `docker rm -f <container>` and `docker volume rm <container>-vol`.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/uninstall.sh` — `runner_agents`, `--forget-runners`

### Purge keeps refusing over agents on a runner that were already deleted ("These agents run on another machine (a runner)")
- **Check:** the agents it names are gone from the app (deleted there); `sqlite3 data/hatchabot.sqlite "SELECT name, state FROM agents"` shows them `DELETED`.
- **Cause:** before v2.171.0 the runner check counted every agent row on a runner, and the app keeps a deleted agent's row as history. Deleting the last agent on a runner left purge blocked for good, asking to delete agents that were already deleted. Now a `DELETED` row does not count; any other state still does.
- **Fix:** upgrade, then purge again. Before that, `--purge --forget-runners` goes on (check the runner with `docker ps -a` first: nothing of a deleted agent should be there).
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/uninstall.sh` — `runner_agents`

### Uninstall says "none running" while agents made before the rename still run, and a purge leaves their containers and volumes
- **Check:** `docker ps -a` lists `agentclaw-<12 characters>` containers and `docker volume ls` their `agentclaw-vol-…` volumes after an uninstall; the database's `runtime_ref` for them is `docker://` and a bare id, with no `hatchabot-` or `agentclaw-` in front.
- **Cause:** before v2.171.0 uninstall looked for a container named the bare id and a volume `<id>-vol`, while the runtime names such an agent `agentclaw-<short>` and `agentclaw-vol-<short>` (`dockerNames`). It found none, left them running, and a purge then deleted the database and key that mapped them.
- **Fix:** upgrade, then run uninstall again. Already purged: `docker rm -f agentclaw-<short>` and `docker volume rm agentclaw-vol-<short>` for each one `docker ps -a` lists (their data cannot be read without the deleted key).
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/uninstall.sh` — `agent_names`, `VOL_NAMES`; `src/domain/dockerNames.ts` — `dockerNames`

### Uninstall said Hatchabot is no longer running, but its web app still answers (it was run after `su -` or `sudo -iu`)
- **Symptom:** `uninstall.sh` ended with "Hatchabot is no longer running or installed on this machine.", and the app is still up; after a `--purge`, on a database that is gone. From the release with the fix it stops instead: "could NOT stop hatchabot.service (systemd says nothing) — kept", then "systemd gave no answer: this shell cannot reach the user's own systemd (no user bus)", exit 1, nothing removed. In the same shell `follow-channel.sh --uninstall` and `follow-latest.sh --uninstall` said "Stopped following …" while their timer went on upgrading the machine.
- **Check:** `systemctl --user status hatchabot` in that shell says "Failed to connect to bus", and `echo "$XDG_RUNTIME_DIR"` prints an empty line.
- **Cause:** a shell got with `su` or `sudo -u` has no way to the user's own systemd, which runs Hatchabot, so every `systemctl --user` fails there. Before the fix uninstall read that as "no such unit": it passed over the running service, stopped the agents and, with `--purge`, deleted the database and `.env` under it.
- **Fix:** log in as the user Hatchabot runs as (SSH, or at the machine), or in that shell run `export XDG_RUNTIME_DIR=/run/user/$(id -u)`, then run the uninstall again: it stops the service that was left running and removes its units. A timer left running is stopped the same way, by its script's `--uninstall` run again. Where systemd does not run the machine at all (WSL without it, a container) no unit can be running: uninstall goes on, removes the unit files, and says it stopped no server; stop one you started by hand yourself. If that user's systemd cannot be started on this machine, delete `~/.config/systemd/user/hatchabot*` by hand, then run it again.
- **Fixed in:** `v2.212.0` (HB-2174).
- **Code:** `scripts/uninstall.sh` — `NO_BUS`, `no_systemd`; `scripts/systemd-quote.sh` — `stop_user_timer`

### `sudo ./scripts/uninstall.sh` said Hatchabot is gone, but it still runs; with `--purge` its data was deleted under it
- **Symptom:** run with `sudo`, uninstall ended with "Hatchabot is no longer running or installed on this machine.", having named no unit it stopped, and the app is still up. With `--purge` the database and `.env` are gone too. From the release with the fix it stops first: "✗ This is root, and Hatchabot runs as …, whose checkout this is (…/hatchabot.service)", exit 2, nothing stopped or removed.
- **Check:** as the user Hatchabot runs as, without sudo: `ls ~/.config/systemd/user/hatchabot*` still lists its units, and `systemctl --user is-active hatchabot` says `active`.
- **Cause:** Hatchabot is a service of one user, and with `sudo` the script looked for it in root's home folder, where there is none: it passed over every unit without a word. On a Mac `sudo` keeps the home folder, but root's launchd does not list the user's jobs, so each read as stopped.
- **Fix:** run it again as that user, without `sudo`: it stops the service that was left running and removes its units. Data a `--purge` deleted comes back only from a backup set ("Restoring from backup" in the README). As root it goes on when the user the checkout belongs to has no unit of Hatchabot's: an install root runs itself. A run that finds no service to stop, as root or as another user of the machine, says at its end that one another user runs, or that was started by hand, is still running, and no longer that Hatchabot is gone.
- **Fixed in:** `v2.212.0` (HB-2225).
- **Code:** `scripts/uninstall.sh` — `user_home`, `CHECKOUT_OWNER`, `UNITS_FOUND`

### Uninstall said Hatchabot is no longer running, but an agent's container is still up
- **Check:** `docker ps` still lists the agent; `docker stop <name>` fails with an error from the daemon (permission denied by a security profile, a daemon that is stuck).
- **Cause:** before v2.171.0 uninstall ignored a failed `docker stop`: it said the containers were stopped, that Hatchabot was no longer running, and exited 0. Now it names the agents still running, says Docker would not stop them, and exits 1; a `--purge` that cannot remove one keeps the database and `.env`, the map to it.
- **Fix:** see why with `docker inspect <name>` and the Docker daemon's log (`journalctl -u docker`), then `docker stop <name>`. The service and its units are already removed; nothing else needs redoing.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/uninstall.sh` — `running_agents`, `AGENTS_UP`

### After uninstall, an agent's browser container (`…-browser`) is still running
- **Check:** `docker ps --filter label=hatchabot.role=browser` lists one whose `hatchabot.browser-of` label is one of the uninstalled install's agents.
- **Cause:** before v2.171.0 uninstall removed the agents' doormen and the memory search service but never looked for the browsers the agents' browser option starts, so they stayed up in the stopped agents' network. Now they are removed with the doormen, before the agents stop.
- **Fix:** `docker rm -f <name>-browser` for each one. It holds nothing: the agent's next start makes it again.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/uninstall.sh` — `service_containers`; `src/providers/localDockerProvider.ts` — `ensureBrowser`

### The channel timer says a release "will not be retried", or the service restarts every ten minutes
- **Check:** `journalctl --user -u hatchabot-follow-channel` (or `-u hatchabot-follow-latest`); `cat ~/.local/state/hatchabot/follow-channel-failed* ~/.local/state/hatchabot/follow-channel-tries*` (from v2.168.0 each install's records end in a number of its own).
- **Cause:** before v2.153.0 a network failure counted as "release failed", so a release was set aside without being tried. An install that always failed rolled back and restarted the service on every tick.
- **Fix:** For a follow-latest timer, check the release in `${XDG_STATE_HOME:-$HOME/.local/state}/hatchabot/follow-latest-failed` and run `rm -f "${XDG_STATE_HOME:-$HOME/.local/state}/hatchabot/follow-latest-failed"` to retry it. For a follow-channel timer, [clear the affected install’s marker](install-and-upgrade-2.md#one-of-two-installs-under-the-same-user-stays-on-an-old-release-and-its-channel-timer-does-nothing). From v2.153.0 a failing install is retried with growing waits, set aside after 8 failures in a row, and never restarts the service.
- **Fixed in:** `v2.153.0`
- **Code:** `scripts/follow-channel.sh` — `MAX_TRIES`; `scripts/upgrade.sh` — `rollback`


### The channel timer set a release aside after the disk had been full for a while
- **Check:** `cat ~/.local/state/hatchabot/follow-channel-failed*` names the release (on the machine that follows the newest tag, `follow-latest-failed`); `journalctl --user -u hatchabot-follow-channel` (or `-u hatchabot-follow-latest`) shows "is full" or "(a full disk?)" lines before "did not complete 8 times in a row".
- **Cause:** before v2.178.0 a full disk ended `upgrade.sh` with exit 3, the same as an install that failed, and the eighth in a row set the release aside until the channel's next one. Now a full disk, or a folder it cannot write, is exit 5: the timer waits longer each time as before, but never counts it against the release. The wait doubles by the release's own failed tries (a day at most); tries that only the disk failed wait an hour at most, however long the disk stays full (twelfth review: before, nine of them made the wait a day, and the release, once there was room, waited that day for its first try of its own). That covers a bundle's download, unpacking and swap, and on a git install the checkout and `npm ci` (their error says "No space left on device" or a disk quota, or the disk has under 64 MB left), the upgrade's own records (the pin, the channel it follows, the checkout's record, the lock and its folder) and the temporary copy of the script. A lock it could not write its name in is removed, where it was left behind and the next hour of runs said "Another upgrade … is running". Only those exit 5: another command that exits 5 under the script is exit 3, and so is "ENOSPC: System limit for number of file watchers reached", which is the inotify watcher limit and not the disk. `deploy-release.sh` and the follow-latest timer do the same for a production checkout. A timer that cannot write its own record of the try on the full disk says "Could not record this try" and keeps it in the user's runtime folder (`$XDG_RUNTIME_DIR`, only when it is a folder of the user's own, and never through a symlink) until it can, so it still waits; with no runtime folder it keeps nothing and says the next tick tries again (never in a shared `/tmp`, where another user could plant the file). Before, it stopped there with no word and tried again every ten minutes. The record keeps the three fields the timers of releases before read (`<release> <failures> <time>`); how many of those failures were the disk's is kept beside it, in the same name with `.disk` (tenth review: a fourth field in the record made an older timer, after a rollback, start its count again). The checkout is asked in English (`LC_ALL=C`), and the install for its messages only (`LC_MESSAGES=C`, the user's `LC_ALL` moved to `LANG`), so a build keeps the user's locale (fourteenth review: `LC_ALL=C` over the whole install set every category); either way a full disk is read as one in any language, and their errors are kept in the state folder, not `$TMPDIR`, which may be the same full disk, and the last 4 KB in memory too, for when that file cannot be written. Where the state folder takes no new file, the errors go to `$TMPDIR`, so the path a permission names is still said (twelfth review: it said "could not write what it needed"). A step's words that say the disk ("No space left on device", ENOSPC, a disk quota, or a write that came up short with no reason given: "unable to write", "write error", "short write", as git's "fatal: unable to write new index file") are the disk; so is any failure when the disk has under 64 MB left, whatever it said. Words that say a permission or a read-only disk on writing ("Permission denied", EACCES, "Read-only file system", EROFS from opening, making, renaming, writing, copying or moving: npm's cache folder it may not write, a move onto a read-only disk) are the machine's too, exit 5, when the path they name is one of this install's own places (the install, its state folder, npm's and node-gyp's caches in the home folder, `$TMPDIR`); a write refused anywhere else, such as a global install into `/usr/local`, is the release's own, exit 3 (fourteenth review), and the run names the path they give: "This user could not write … (above: no permission there, or a read-only disk)" (tenth review; before, they were exit 3 and counted against the release). An ssh key a server turned away ("Permission denied (publickey)") is not one of them, nor a file the step could not run (a script without its execute bit, such as the release's `ensure-deps.sh`: bash's exit 126, npm's "code 126", "sh: 1: …: Permission denied", Node's "spawn … EACCES"), which is the release's own, exit 3 (eleventh review). Bash's own "line N: FILE: Permission denied", which it says both for a file it could not run and for a redirection it could not write, is judged by FILE: a regular file in the release's tree without its execute bit, that this user may write, is the release's (3); any other (a file outside the release, a record of the install's made read-only, or a file of its own on a disk mounted `noexec`) is the machine's, 5 (twelfth review). Words of its own (npm's lockfile mismatch) with more room than that are the step's own failure, exit 3. Only the step's last lines are judged (the last 20, 2 KB at most), which hold the error that ended it, and each line on its own (twelfth review: "spawn" on one line and EACCES on a later one read together as a file it could not run, so npm's "EACCES: permission denied, mkdir …" after gyp's "spawn make" was exit 3): before the eleventh review an early warning decided, such as gyp's "WARN EACCES" for its dev dir before a compile error, which then read as a permission (exit 5). Those last lines are kept in memory as the step runs, and the log is read only when there is nothing there: a log that stopped taking lines part-way, on the disk that filled, held only the step's earlier warnings. Each step is judged by its own words only: a warning an earlier step printed (the checkout's, say) no longer decides an install that failed after it. The lock's folder and the checkout's record, written before anything moves, are judged as the channel files are: something in the way is named (exit 2); any other failure there (no room, no permission, a read-only disk) is the machine's, 5, never the release's, as these are the install's own files. So is the lock itself: "Could not take the upgrade lock …" shows what mkdir said and names the folder to check, and is 5. Another upgrade holding the lock (exit 4) is routine: the channel timer's tick ends there quietly (0) and counts nothing, with the release found or offline, and so does the follow-latest timer's, its repair of a cut-off deploy too (tenth review); a full disk (5) still ends the tick as failed, so the unit shows it, but is never counted against the release. A relative `HATCHABOT_PROD_DIR` (run from another folder) is made absolute after the deploy's `cd`: before, the disk was looked for at a folder that was not there, and a nearly full one read as the release's failure (tenth review). `deploy-release.sh` says 5 only to a caller that sets `HATCHABOT_FOLLOW_KNOWS_5=1`, as `follow-latest.sh` does from v2.178.0: the timer that runs a new release's deploy is the release before's, and one from before 5 tried again every tick with no wait. To any other caller (that older timer, or a deploy by hand) the disk is 3, as it was, and it still says the disk is full. Under 64 MB left, a release that cannot install (npm's lockfile mismatch) is taken for the disk too, and not counted against it: a full disk whose error names no reason could not be told from it (eighth review). The channel files are written whole or not at all: a write that fails leaves the old value, not an empty file; one that is a link to a file (stow, a dotfiles folder) is written through, and the link kept. The records the swap and the checkout keep as they go (`.swapping`, its `in` lines and `restarted`, and the checkout's `restarted`) are judged the same way when a write fails: the disk is 5, after the old release is put back. Their errors are kept beside the lock, and one a killed run left there is removed by the next run to take the lock.
- **Fix:** Free about 1 GB. For a follow-latest timer, check the release in `${XDG_STATE_HOME:-$HOME/.local/state}/hatchabot/follow-latest-failed` and run `rm -f "${XDG_STATE_HOME:-$HOME/.local/state}/hatchabot/follow-latest-failed"` to retry it. For a follow-channel timer, [clear the affected install’s marker](install-and-upgrade-2.md#one-of-two-installs-under-the-same-user-stays-on-an-old-release-and-its-channel-timer-does-nothing).
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/upgrade.sh` — `STEP_LOG`, `disk_full`, `no_stage`, `swap_failed`, `pin_named`, `remember_channel`, `unpin`; `scripts/follow-tries.sh` — `tries_open`, `tries_waiting`, `tries_put`, `note_try`, `forget_tries`, `HELD`; `scripts/follow-channel.sh` — `tries_open`, `note_try`; `scripts/deploy-release.sh` — `STEP_LOG`, `finish`, `PROD`; `scripts/follow-latest.sh` — `tries_open`, `note_try`, `repair_cut`, `HATCHABOT_FOLLOW_KNOWS_5`; `scripts/upgrade-helpers.sh` — `machine_short`, `said_kind`, `said_path`, `own_place`, `disk_short`, `step_tee`, `step_tail`, `new_step_log`, `run_step`, `step_short`, `put_rec`, `change_failed`, `put_line`, `put_failed`, `take_lock`, `lock_short`, `put_dir`

### An upgrade or deploy says "Putting vX back did not work either (above), so … may be part-way between vX and vY"
- **Check:** the lines above it give why the step failed and why the rollback did too (a checkout git refused, a file it could not replace); `ls ~/.local/state/hatchabot/upgrade-*.from` (a git install or production checkout) or `ls -a <install>/.swapping` (a bundle install) shows the record of the change is still there.
- **Cause:** a step of the upgrade (or deploy) failed, and putting the previous release back failed as well, so the install may hold some of each. Before v2.178.0 that was not said: the run went on to say the disk was full (exit 5), which reads as "the previous release is back as it was; try again later". Now it says the rollback did not work, names the two releases, says what to run, and exits 3. A bundle's rollback on the disk that filled no longer needs room: the unpacked bundle is removed first, and a `.swapping` it cannot rewrite as the files go back no longer stops it ("Could not write …/.swapping as the files went back (a full disk?): they are back all the same."), so the run ends as the disk's, exit 5. Before the twelfth review that ended "did not work either", exit 3, with the old release a rename from back. A rollback cut off after that (killed before it removed `.swapping`) is finished by the next run, which keeps the files it finds put back: the unpacked bundle is gone, so it cannot tell them from the new release's, and before the fourteenth review it removed them, and the install lost the old release's files.
- **Fix:** fix what the lines above name (free space, a permission, a stuck file), then run what it says: `hatchabot upgrade` on an install, or `scripts/deploy-release.sh vY` for a production checkout. Either one puts vX back first from the record it kept, before anything else (the timers do the same on their next tick).
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/upgrade.sh` — `REDO`, `undo`, `rollback_bundle`, `restore_prev`; `scripts/deploy-release.sh` — `REDO`, `rollback`; `scripts/upgrade-helpers.sh` — `change_failed`

### The channel timer says "Could not read …/follow-tries.sh: this tick keeps no count of its tries"
- **Check:** `ls -l scripts/follow-tries.sh` in the install (on the machine that follows the newest tag, beside `follow-latest.sh`): missing, or not readable by the user the timer runs as.
- **Cause:** both timers keep the count of a release's failed tries through that one file. Missing or unreadable (a checkout cut off part-way, a permission changed by hand), it stopped the timer before it could hand a cut-off upgrade to its repair. Since v2.178.0 the tick goes on without it: it counts nothing and waits for nothing, so it tries the upgrade (or the deploy) every tick, and says so.
- **Fix:** put it back: on a git install `git checkout -- scripts/follow-tries.sh`, on a bundle install `hatchabot upgrade` (it repairs a cut-off swap first), or fix its permissions.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/follow-channel.sh` — `tries_open`; `scripts/follow-latest.sh` — `TRIES_HELPER`

### An upgrade or deploy says "… is in the way of the upgrade lock"
- **Check:** `ls -l ~/.local/state/hatchabot/upgrade-*.lock.d`: the named path is a file, a symlink (dangling or not) or another kind of entry, not a folder.
- **Cause:** the upgrade lock is a folder made there for each run. Something else at that path (a file left by a tool, a link, or one made by hand) could never be taken, and before v2.178.0 every run said "Another upgrade … is running" (or, once the lock read failures as the disk, that the disk was full; a dangling symlink was read that way until the fourth review). Now it is named and the run refuses (exit 2) without changing anything. The same goes for a folder (or anything not a file) where `hatchabot upgrade` writes which channel the machine follows (`data/channel`, `~/.config/hatchabot/channel`) or a pin's record beside the lock, or where it writes them first (the same name with `.tmp`): "… is in the way". It said the disk was full (exit 5). Since the seventh review the same goes for the checkout's record beside the lock (`upgrade-<n>.from`, from `upgrade.sh` and `deploy-release.sh`) and for a file where the lock's folder (`~/.local/state/hatchabot`, or one above it) should be. Since the tenth review a file where a folder above any of these records goes (`~/.config/hatchabot` a file, or this install's `data`) is named the same way: mkdir's failure there read as the disk (exit 5). A link to a file there is written through (the file it names is replaced, the link stays); a link to no file, dangling or to a folder, is in the way.
- **Fix:** remove it (`rm` the path the message gives), then run the upgrade again.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/upgrade-helpers.sh` — `take_lock`, `lock_in_way`, `put_line`, `put_dir`, `link_end`, `put_failed`

### With no network, the channel timer leaves an upgrade that was cut off half done
- **Check:** the install has `.swapping` (a bundle install) or `~/.local/state/hatchabot/upgrade-<number>.from` (a git install), and the machine is offline; `journalctl --user -u hatchabot-follow-channel` shows ticks that do nothing.
- **Cause:** before v2.178.0 a tick that could not find which release the channel names stopped there, before the repair, so the service stayed half changed until the network came back. Now the tick asks `upgrade.sh` for the repair alone (`HATCHABOT_UPGRADE_REPAIR_ONLY`), which needs nothing from the network; the release waits for a tick that can find it.
- **Fix:** upgrade. Until then, run `hatchabot upgrade` once the network is back: it repairs first.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/follow-channel.sh` — `repair_due`; `scripts/upgrade.sh` — `REPAIR_ONLY`

### Pinned with `hatchabot upgrade vX.Y.Z`, but the channel timer upgraded the machine again minutes later
- **Check:** `cat <install>/data/channel` (or `~/.config/hatchabot/channel`) names the pinned version, yet `journalctl --user -u hatchabot-follow-channel` shows a run that started before the pin finished and then upgraded ("Upgrading vX.Y.Z → …").
- **Cause:** the channel timer reads the channel, finds the release it names, and then runs `upgrade.sh` with that channel. Before v2.178.0 only a run with no channel named read the channel file again under the lock, so a pin (or another channel) set while the timer's run waited for the lock was undone by it, and the machine left the release it was pinned to. Now the timer's run, and any run naming stable, beta or latest, reads it again once the lock is held; when it holds a pinned version or another channel, it changes nothing, says "The channel changed while this waited: this machine now follows …, not …, so nothing was changed." and exits 4, which the timer reads as routine, as it reads a lock another upgrade holds: the tick ends quietly and counts nothing, so the release's tries and a release set aside stay as they were (thirteenth review: an exit 0 read as an upgrade done, and cleared both for a release never tried). The pin itself was kept all along: the next tick sees it and leaves the machine alone.
- **Fix:** upgrade. Until then, pin again: `hatchabot upgrade vX.Y.Z`.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/upgrade.sh` — `RECHECK`, `remembered_channel`; `scripts/follow-channel.sh` — `HATCHABOT_UPGRADE_BY_TIMER`

### A release whose native module will not compile is retried every hour and never set aside, as if the machine were at fault
- **Check:** `journalctl --user -u hatchabot-follow-channel` (or `-u hatchabot-follow-latest`): each try ends in the build's own errors (`gyp ERR! build error`, a compiler's `…: error: …`, `make: *** … Error 1`) and then "could not go ahead on this machine" or "This does not count against vX"; above them a warning such as `gyp WARN EACCES current user ("…") does not have permission to access the dev dir "…"`, or another line that says EACCES or "Permission denied" and names no path. The release's tries file (`~/.local/state/hatchabot/follow-channel-tries-<n>`, or `follow-latest-tries`) has a `.disk` beside it with the same count.
- **Cause:** the upgrade and the deploy judge a failed step by its last lines, and a line that said a permission was the machine's (exit 5, never counted against the release). Before v2.178.0 that held for a warning too, and for a line that names no path (gyp quotes its dev dir in double quotes, which were not read): a build that failed on its own was called the machine's, and the timer tried it again for ever. Now a warning (`WARN`, `npm warn`, `warning:`) decides nothing (its disk words still count: npm says a full disk as `npm WARN tar ENOSPC`), a path in double quotes is read like one in single quotes and judged by where it is, and the step's own words of failure (gyp's `ERR!`, a compiler's `error:` or `fatal error:`, make's `***`) outrank a permission line that names no place, which is the machine's only when nothing else says why (fifteenth review).
- **Fix:** upgrade. The release's build failure then counts against it: the timer waits longer each time and sets it aside after 8 tries in a row, until the channel's next release.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/upgrade-helpers.sh` — `said_kind`, `said_path`, `disk_words`, `own_place`

### An upgrade truncates a denied path or retries a release that writes to an external read-only mount

- **Check:** Compare the summary with Bash's earlier “line …: …: Permission denied” message. Check for a space in the path, a leading “cd:” in the summary, or a “Read-only file system” message followed by exit 5 for a path outside the install, caches, state and temp folders.
- **Cause:** The upgrade helper treated whitespace as the start of the filename when reading the Bash diagnostic. A truncated external path looked relative to the install. A later parser included the Bash builtin name.
- **Fix:** Use the full path in the earlier message to check permissions for the user running the upgrade. On a disk with ample space the corrected helper uses the full path. A read-only write inside the install gives exit 5 and the timer retries without counting it. A write to an external mount such as `/srv/shared files/output` gives exit 3 and counts against the release.
- **Fixed in:** `v2.205.0`
- **Code:** `scripts/upgrade-helpers.sh` — `said_path`
