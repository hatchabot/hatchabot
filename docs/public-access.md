# Public access: "Reach it from anywhere"

By default a self-hosted Hatchabot is reachable on your network and your
tailnet, and from nowhere else. Public access makes its **sign-in page
reachable from the internet**, so the people you invite need no Tailscale app:
they open an address and sign in.

It is **off** unless the machine's owner turns it on, and it cannot be turned
on, or stay on, unless every safeguard on this page holds. The first provider
is **Tailscale Funnel**; the safeguards are the same for any later one.

Status: released in v2.114.0, off by default. Nothing here has run against a
real tailnet yet; see "Not verified yet" at the end, and "Open" for what is known
and not fixed.

## What it is, in one picture

```
 internet ──TLS──▶ Tailscale's relay (does not decrypt)
                       ▼
        tailscaled on this machine: ends TLS, proxies to
                       ▼
   127.0.0.1:8092  THE PUBLIC LISTENER  ── every request here is a stranger
                       ▼
               the same Hatchabot app
                       ▲
   0.0.0.0:8080    the private listener ── this machine, the LAN, the tailnet
   127.0.0.1:8094  its door for `tailscale serve` (443 lands here): private too
                       ▲
        browsers at home / on the tailnet, the CLI, agents, runners
```

Two listeners, one app. **Which listener a request arrived on decides its
trust class, and nothing else does** (`src/api/trust.ts`): every socket the
public listener accepts is recorded when it connects, and a request is
"public" if and only if its socket is one of those. Funnel is pointed at the
public listener's port and no other.

The private side has a second door, for `tailscale serve` alone
(`src/api/proxyListener.ts`, `HATCHABOT_PROXY_PORT`, 8094, on 127.0.0.1).
It is private, as port 8080 is, and changes no trust class; it only says
whose address a sign-in miss counts against. Its sockets are recorded the
same way, and only on them is `X-Forwarded-For` read: the last value, the
one tailscaled sets (HB-1239, HB-1435), and only from a connection made by
a program of a user other than Hatchabot's own (`src/ops/peerUser.ts`,
decided once per connection; the connections waiting share one read of
the kernel's tables at a time, and past 256 waiting at once a connection is
not believed, so a flood of them costs a bounded amount of work; a
connection left that way, or not found, is asked again at its next request,
one at a time, and that request is not believed while the answer is out). On port
8080 the peer is itself, whatever it sends. An agent's container that is a
loopback peer (a rootless daemon, Docker Desktop) can reach this port too,
but it connects through programs of Hatchabot's own user (slirp4netns or
pasta, Docker Desktop's backend), so it cannot choose its sign-in limit here
either: it is counted as itself.
Another user's programs on the machine can choose theirs here: tailscaled
runs as root and Caddy as its own user, which is why, on a home machine,
only proxies should run as other users; on a shared host the tenant's
firewall rule keeps the other tenants off this port (docs/shared-host.md).
A Tailscale that runs as Hatchabot's own user (the Mac App Store app, a
userspace `tailscaled`) is not believed unless its uid is listed in
`HATCHABOT_PROXY_TRUST_UIDS`; `hatchabot doctor` says when that is so.
On a Mac nothing else is believed yet: `lsof`, which Hatchabot asks there,
sees only its own user's programs, one after another, so a connection it
does not find (root's, or one that closed while it looked) is not
believed, and every tailnet device shares one sign-in limit.
Funnel pointed at this port fails safeguard d, as at 8080.

Why not read a header? Funnel traffic reaches Hatchabot from `127.0.0.1`
(tailscaled proxies it) and tailscaled marks it `Tailscale-Funnel-Request: ?1`.
A design that trusted "no Funnel header means local" would hand owner-level
trust to any request that arrives without it: a proxy change, a missing
header, a second path to the port. With a separate listener, no header a
visitor sends, and no header a proxy forgets, moves a request between classes.

## Who Hatchabot trusts

Hatchabot is a household product. The accounts on one install belong to
people who trust each other, a parent, a spouse, a child, a close friend,
the way a family shares its Wi-Fi password:

- **Household accounts trust each other**, credentials included. They may
  share AI sources, the household's media and search keys, and bots, and see
  how much each other uses them. Each account still sees and changes only its
  own agents: that guards against mistakes (a child deleting a parent's agent)
  and limits what one stolen password can do. It is not a wall between people
  who distrust each other, and a way for one household account to learn about
  or use another's things is not treated as a security bug.
- **Outsiders are not trusted:** anyone who reaches the public address, people
  who message an agent's bot or knock on its chat (until the owner lets them
  in, and once they are removed), and whoever wrote the web pages, mail and
  files an agent reads. So is a web page someone opens in their own browser: it
  can make its name answer `127.0.0.1` and send requests that the browser calls
  same-origin (DNS rebinding). With sign-in on it has no session. Where a
  request needs none, the name it was sent to is looked at
  (`src/api/requestOrigin.ts`): with sign-in off, a name that somebody outside
  could own is refused, for reads too, unless `HATCHABOT_PUBLIC_URL` names it.
- **Agents are not trusted.** An agent runs code its AI writes and reads what
  outsiders send it, so it stays in its container: no Docker socket, no host
  network, a network of its own, and only the credentials it was given. Those
  credentials (the household's keys among them) are within its reach, and so
  within reach of anyone who gets it to misbehave: the accepted cost of
  sharing them.

The rest of this page is about the outsiders.

## Who can reach what

| Who | Where they connect | What they are to Hatchabot |
|---|---|---|
| Anyone on the internet | the public address (`https://<machine>.<tailnet>.ts.net:8443`) | **public**: the least trusted class. Never "on this machine", never the tailnet. |
| A device on your tailnet | `https://<machine>.<tailnet>.ts.net` (`tailscale serve`, to `127.0.0.1:8094`) or `http://…:8080` | private, as before |
| A device on your LAN | `http://<machine>:8080` | private, as before |
| This machine itself | `http://localhost:8080` | private; "on this machine" for first-run set-up, as before |
| Agents, runners, the CLI, another Hatchabot | port 8080 or the doors (8091, 8093) | private, by their own tokens, as before |

A tailnet device that opens the **public** address is public too: the class
belongs to the listener, not to the person.

What is different for a public request, everywhere in the code:

| Place | Private (unchanged) | Public |
|---|---|---|
| "On this machine" (`onThisMachine`, the first-run set-up code) | loopback, sent to `localhost` or the machine's own name, with no proxy headers, not through the listener for `tailscale serve`, and only once Docker has said its containers are not loopback peers (the Docker every later docker call goes to: the start pins the docker client's current context) | never |
| Creating the first account; the owner's first claim | allowed on the machine, or with the set-up code | refused |
| In-process calls of the management agent (`internalPrincipal`) | accepted from loopback with the process secret | refused |
| `x-hatchabot-owner` (test switch `HATCHABOT_ALLOW_OWNER_HEADER`) | read when the switch is on | never read; and the switch being on fails safeguard d |
| Command-line tokens, peer (rehost) tokens, Google bearer tokens | accepted | not looked at: a browser session is the only way in |
| HTTPS (which decides `__Host-`/`Secure` cookies) | from `X-Forwarded-Proto`, TLS, or the public URL's host | always |
| The visitor's address for limits | the socket; on the listener for `tailscale serve` (`HATCHABOT_PROXY_PORT`, 8094) only, the last `X-Forwarded-For` value, the one tailscaled sets | the address tailscaled reports (the last `X-Forwarded-For` value) |
| Sign-in failure counts | per address and per account | separate `pub:` buckets, so the internet can lock an account out of the public address only |
| A session | the session cookie | the session cookie **and** the public pass (below) |
| A request replayed inside the process (a confirmed change of the management agent) | private | stays public: it is stamped with a secret that never leaves the process |
| Reset links, invitation links | built from a configured address, never from `Host` | the same rule. While public access is on and serving they are made for the public address (the person opening one may not be on the tailnet); otherwise for the private one |

## The safeguards

Public access can be turned on only when every one of these holds
(`src/api/safeguards.ts`). The API refuses otherwise and names what is
missing; `hatchabot doctor` fails when public access is on with any of them
off; and the running process re-judges them every minute: with one off, **the
public listener answers 503 to everyone** until it is fixed (fail closed), and
the log says which.

| | Safeguard | What enforces it | What it stops |
|---|---|---|---|
| a | A sign-in per person: `accounts` or `identity` mode. The shared-password mode is refused. | `evaluateSafeguards`; the gate refuses everything public in password mode | One guessable secret guarding everything |
| b | A second factor for everyone who signs in with a password, and for everyone with owner rights: a passkey or an authenticator app, with one-time backup codes. The owners must have theirs before public access can be on; anyone else without one is stopped at the public address until they add one. A Google account without owner rights is exempt (Google is its factor). Chat-only guests are exempt only if the owner says so (see "Who needs a second factor"). | The owners' enrolment is checked before the switch; at the public address the gate asks everyone for it at sign-in and again before sensitive actions (`src/api/publicAccess.ts`, `secondFactor.ts`) | A stolen, guessed or phished password; a Google session on a borrowed laptop |
| c | Only invited people. At the public address only existing accounts and pending invitations can sign in; nobody registers there; the machine cannot be claimed there. | The `HATCHABOT_PUBLIC_INVITED_ONLY` switch must be on; the route table refuses first-run routes; `/v1/session` refuses a Google account this install has never met; the owner's first claim is refused | Strangers becoming accounts; a fresh machine being taken from the internet |
| d | Public traffic on its own listener, never trusted as local. | `trust.ts`; the listener binds `127.0.0.1` only; safeguard fails if Funnel points at the private port, if the ports clash, if `HATCHABOT_ALLOW_OWNER_HEADER` is on, or (while public access is on) if Funnel's configuration cannot be read | A forged or missing header upgrading a stranger to "this machine" |
| e | Only what outsiders need is served there. Every route has a class; an unclassified route is refused. | `src/api/publicRoutes.ts`, enforced in one hook before the handler; `test/publicRoutes.test.ts` sweeps every registered route | Machine-level routes, and any route added later, being reachable by accident |
| f | Limits and lockouts keyed for public traffic. | `auth.ts` (`throttleKeys`): per address, per account with a lockout that doubles each time (one window, two, four, up to a day), a ceiling on all public failures together; a guess still being checked counts as a miss until it is answered (`reserve`), so a burst cannot outrun the limit; request ceilings per address and overall | Password and code guessing; one visitor locking the owner out of the private address |
| g | A notice on a sign-in from a new device, to the person and to the owner. | The gate, on the first use of a public sign-in from a browser it has not seen: in the app (home screen) and on Telegram when linked, with the browser, the approximate source, and "sign out everywhere". Limited, so a valid password cannot be used to spam: see "New-device notices" | A break-in going unnoticed |
| h | Stricter sessions there. | `__Host-` cookies always; the public pass ends after `HATCHABOT_PUBLIC_IDLE_MINUTES` without use (12 hours; the session cookie alone lasts 30 days); step-up for sensitive actions; HSTS, a content security policy (`publicCsp`) under which scripts come only from the app's own files (and Google's sign-in, in identity mode) and no inline script runs (HB-0812), `frame-ancestors`, `nosniff`, `Referrer-Policy: no-referrer` | A session left open; framing; a cookie handed out without `Secure`; a script written into a page by a missed escape |
| i | Automatic upgrades on the `stable` channel. | `src/ops/autoUpgrade.ts`: the `hatchabot-follow-channel` timer is enabled, running, follows `stable`, upgrades this install (its folder, links resolved, not another install of the same user's), and the machine is not pinned to a version | A public machine that never takes a security fix |
| j | A record of every public sign-in, failure burst, second factor added, removed or reset, and the switch going on or off. | `security_log` in the database; Settings → You → Reach it from anywhere → Record | Not knowing what happened afterwards |

The app's content security policy also protects pages on the main listener
(LAN and tailnet), even with public access off (HB-1585). Pages that provide
their own policy keep it, and the proxied OpenClaw console is excluded. The
public listener's other response headers retain their existing scope.

### Who needs a second factor

At the public address, by default and with no setting to turn it off:

| Who | At the public address |
|---|---|
| An account with owner rights (a password or Google) | Must have one, or public access cannot be on. Asked for it at sign-in and before sensitive actions. With none: refused, and told to add one at the private address. |
| Anyone else who signs in with a **password** | Must have one. With none they are **stopped**: nothing works there but the second-factor screen. If they arrived, in the last half hour, by an invitation, a reset link or a recovery code, they are sent to add one (their password is asked for as well). Otherwise they are told plainly: ask the owner for a reset link and add one right after using it, or add one at the private address. |
| A **Google** account without owner rights (identity mode) | Exempt: Google is their second step. If they add a factor, it is asked for. Step-up routes still need one. |
| A **chat-only guest**, if the owner has turned on "Let chat-only guests in without a second factor" | Let in with their password, for the chat and nothing else (below). Off by default. |

`HATCHABOT_PUBLIC_SECOND_FACTOR_FOR_ALL` was the opt-in before this was the
rule. `=1` now changes nothing. Any other value (`0`, `off`, …) is **ignored**:
it is not a way to weaken the rule, and `hatchabot doctor` warns that the line
does nothing.

**A chat-only guest**, exactly (`store.isChatOnlyGuest`, read from the database
on every request), is an account for which all of this is true:

1. it signs in with a password and has no owner rights over the machine
   (not a host-owner account, not the owner of this machine's row);
2. it is an **active member with web chat on** of at least one agent that is
   not deleted, is not the management agent, and **belongs to someone else**;
3. it **owns no agent** (in any state but deleted: running, stopped, archived
   or draft), so it has no console of its own (an owner's console is a shell
   in the agent's container);
4. it owns **no AI source** and **no host or runner**;
5. it has no second factor that works at the public address (with one, it is
   simply asked for it).

The exemption is the owner's deliberate choice: the switch beside "Only
invited people" (Settings → You → Reach it from anywhere), `hatchabot reach
guests on`, or `HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR=1`. It asks
first, in plain words (*"Anyone who learns, guesses or phishes a guest's
password can then read and send in that guest's chats from the internet"*),
can be turned **on** only at the private address, and is on the security
record. What it gives a guest, enforced by the gate for every request
(`guestMay` in `src/api/publicRoutes.ts`): the reads of the signed-in class
(each route still shows only what is theirs), the chat itself (the console
proxy and `POST /v1/agents/:id/chat`), signing out, and dismissing a notice.
Everything else is refused with "Without a second factor you can chat here and
nothing else": creating or changing an agent, linking a Telegram account
(where a reset link would then be sent), every step-up route. The moment any
line of the definition stops being true (they are given an agent, their web
chat is switched off) the next request is judged as a member's. With the
switch on, an account that owns nothing may also **accept a web-chat
invitation** at the public address without a factor: that is how someone
becomes a guest.

Status (`hatchabot reach status`, and the settings page) names everyone who
has no second factor yet, so the owner can send each a reset link.

### The second factor

- **Passkeys** (WebAuthn), implemented with `node:crypto` and a small CBOR
  reader (`src/api/signIn/webauthn.ts`), no dependency. Attestation is `none`: no
  statement is asked for or verified. The RP ID is the public host; the
  origin, the challenge (single use, five minutes), user presence, the
  signature and the signature counter are all checked; a counter that does not
  move forward is refused as a copied key. ES256, RS256 and Ed25519 keys.
  Discoverable credentials are `preferred`, not required. **User
  verification** (a PIN, a fingerprint, a face) is `required` for an account
  with owner rights, asked of the browser and checked in every answer's
  flags; for everyone else it is `preferred`. (An owner's key that cannot
  verify its user, such as a bare security key with no PIN, cannot be added
  and is not accepted: use an authenticator app, or set a PIN on the key.)
- **A passkey belongs to the address it was made at.** It must be added while
  Hatchabot is open at `https://<machine>.<tailnet>.ts.net` (the same host
  the public address uses). A passkey made anywhere else does not count for
  safeguard b. The page says where to go.
- **An authenticator app** (TOTP, RFC 6238, SHA-1, six digits, thirty
  seconds). The secret is kept encrypted with the install's key. A code is
  accepted for its own step and one either side, and never twice.
- **Backup codes**: ten, shown once when the first factor is added, each good
  once, kept as keyed hashes.
- **Google sign-in (identity mode).** Google is the first factor. The owner
  still needs a passkey or an authenticator app, and is asked for it at the
  public address like anyone else. Decided this way because a Google session
  already open on a borrowed laptop, or a phished Google password, would
  otherwise be all it takes to reach the machine's settings from the internet.
- **Changing your factors** needs proof beyond the session: your current
  password at the private address; at the public address, the second factor
  given in the last few minutes. Clearing your own factors
  (`POST /v1/second-factor/reset/me`, `hatchabot second-factor reset <you>`)
  is changing them, and asks for your password too.
- **Before the factor is given**, the second-factor screen at the public
  address learns which kinds to offer (a code, a passkey, a backup code) and
  nothing else: no factor ids, names, dates or "last used", no count of
  backup codes. Whoever holds only the password reads no more than that.
- **Adding your first factor at the public address** needs more than your
  password, because the password is exactly what a thief would have: whoever
  held it would enrol their own phone, and the account would be theirs. The
  sign-in must also have come, in the last half hour, from something sent to
  you out of band: an invitation or reset link from the owner, the Telegram
  recovery link, your recovery code, or (with Google sign-in) a Google
  sign-in just made. Then your password is asked for as well. Otherwise add
  it at the private address. So a member who has no factor yet and cannot
  reach the private address asks the owner for a reset link, and adds one
  right after using it. The page says so, once, where it cannot be missed.
  Making a recovery code needs the same proof, since a code made with the
  password alone would vouch for itself.
- **Changing your password at the public address needs a second factor.**
  Without one it is refused: whoever held only the password could otherwise
  change it, and the real person would be locked out until the owner sent a
  reset link. Change it at the private address, or ask the owner for a reset
  link (a reset link works at both addresses). Settings → You says so in
  place of the form.
- **A lost phone.** Backup codes get you in. Without them: sign in at the
  private address, where no second factor is asked; the owner can also clear
  anyone's factors (`hatchabot second-factor reset <user>`). Clearing the
  factors of someone with owner rights pauses public access at once, until
  they add one again.
- **A factor reset or removed takes its proofs with it.** Every second factor
  that person gave at the public address before the reset (or the removal, or
  an authenticator app replaced by a new one) stops counting, on every copy of
  every cookie: adding a new factor afterwards does not make an old sign-in
  verified again, it is asked for the new one. Someone who removes a factor at
  the public address keeps the proof they gave moments before (the step-up).
- **A password reset does not get around it.** A reset link or recovery code
  used at the public address gives a session that is still asked for the
  second factor.

### Recovery at the public address

- **An account with owner rights is recovered at the private address only.**
  At the public address its reset link (the Telegram one, or one another
  owner sent) and its recovery code are refused, with a plain message saying
  where to go; neither is spent by the refusal, and both work at the private
  address. The refusal is given only to someone holding the link or the right
  code, so it tells a stranger nothing about whose account it is. Asked for
  from the public address, "Forgot password?" makes **no link** for an owner:
  their Telegram gets a message saying an owner is recovered at the private
  address, with that address. Asked for at the private address, an owner's
  link is made for the private address. Members' recovery works at both.
- **"Forgot password?" asked from the internet is held tight**
  (`POST /v1/local-accounts/recover`; its counts are in
  `src/orchestrator/accounts/telegramRecovery.ts`). A username: once an hour, three times
  a day. An address (an IPv6 /64): five asks an hour. All visitors together:
  thirty an hour. **A link that is still good is never replaced**: a stranger
  asking again cannot kill the link the person was just sent, nor an owner's
  two-day reset link. The answer is identical, in about the same time,
  whatever happened: sent, limited, no such account, no Telegram, an owner.
  These counts are apart from the private address's (one ask per username in
  five minutes, as before), so nothing done from the internet keeps anyone
  from recovering at the private address. What a stranger *can* do is use up
  a username's three public asks for the day (each of the first sends that
  person one real link on Telegram); see "What is NOT protected".
- **Guesses at an invitation code are counted** (`GET /v1/invites/:code`):
  ten misses from an address, then refused for the window, at both
  addresses, in the count sign-in links use (never the password form's).
  Coming back to a used or expired link is not a guess.

### New-device notices

A sign-in is "from a new device" as soon as the password is right (the second
factor comes after), so whoever holds one valid password could otherwise send
the person and the owner a Telegram message per attempt. Per recipient and
account: **one notice in ten minutes**, the next one saying how many were
left out. Per recipient: twenty a day. For everyone together: a hundred a
day. The notice in the app follows the same limits. **The security record is
never limited**: every public sign-in is there, with its address and whether
the device was new.

### The public pass

A sign-in made at the public address is given a second cookie,
`__Host-hatchabot_pub`: signed, bound to that session, carrying when it was
last used and when the second factor was last given, under which generation
of the person's factors (`second_factor_generations`: a reset, a removed
factor or a replaced authenticator app moves it on, and a second factor given
under an older one no longer counts). Without a valid one the public address
answers "sign in". When the second factor was given is also kept in a third
cookie, `__Host-hatchabot_factor`, bound to that pass and written only when
the factor is given: the pass is written anew as requests are used, and a
slow one that began before the factor was given used to send the older pass
last, which asked for the factor again at once (HB-0934). The later of the two
counts. That refresh is written as a request is answered, and only while the
pass is still the browser's: its session still signs the person in and it has
not been signed out. Written as the request started, a slow one that began
before a password change sent the old pass back after the change had handed
out the new one, and the browser was signed out (HB-1245). So:

- a session from the private address does not carry over to the public one
  (cookies are shared between ports of one host, so the cookie itself would);
- a public session ends after the idle time, long before the session cookie;
- the second factor given by one person is never inherited by a sign-in as
  another;
- **"Sign out" at the public address ends that sign-in for every copy of its
  cookies**, not only in the browser where it was pressed. The pass is a
  signed cookie, so a copy taken from a shared computer would otherwise keep
  working (step-up included) for as long as it was kept refreshed. A signed-out
  pass is remembered in the database (`public_pass_revocations`) until no
  session cookie could still carry it, so a restart does not bring it back.
  The session cookie itself is unchanged at the private address, where plain
  "Sign out" has always only forgotten this browser's copy; "Sign out on
  every device" ends it everywhere.

## Route classes at the public address

Every route has exactly one class. This table is generated from
`src/api/publicRoutes.ts` (a test fails if it drifts), and a second test
sweeps every route the app registers, in every sign-in mode, and fails if one
has no rule.

- **open**: no sign-in. The route checks its own credential.
- **second-step**: signed in, second factor not given yet.
- **signed-in**: signed in, second factor given if the person has (or must have) one.
- **step-up**: as signed-in, and the second factor given again within `HATCHABOT_PUBLIC_STEPUP_MINUTES` (10).
- **never**: refused there, whoever asks. Also the class of any route no rule names.

What an agent can reach (`GET /v1/access`, `GET /v1/agents/:id/access`, and
Verify now, `POST /v1/agents/:id/access/verify`) is **signed-in**: it shows
names, addresses and times — never a token or a value — and Verify now only
reads inside the agent (docs/access-overview-design.md).

"Rebuild here, empty" (`POST /v1/agents/:id/rebuild-empty`, its owner's yes in
the body) is **signed-in**, as Retry and Rebuild are: for an agent held while
Hatchabot's Docker has none of this machine's agents, it lets its next setup
or rebuild make a new, empty volume here (docs/troubleshooting/docker-disk-and-memory.md).

| Class | What |
|---|---|
| open | The app page and its static files |
| open | What the sign-in screen needs |
| open | Sign-in and sign-out |
| open | One-time sign-in links (hosted installs) |
| open | Invitations to an agent (the code is the credential) |
| open | Account invitations and password reset links (the code is the credential; never the machine owner's first claim) |
| open | Forgotten password (Telegram link, recovery code) |
| second-step | The second-factor screen |
| signed-in | Filing again a change a restart cut off (the new card waits for Confirm) |
| signed-in | Your own account (who am I, sign out everywhere, security notices) |
| signed-in | Command-line tokens: list and revoke |
| signed-in | An agent's OpenClaw console and its legacy bookmarks (the owner, or a web-chat guest in their own conversation) |
| signed-in | Web chat |
| signed-in | An agent's voice configuration status (owner only; no audio or credentials) |
| signed-in | Set up Talk and fixed manager voice-provider network access (owner only; no audio or credentials granted) |
| signed-in | Curated skill choices (owner only; no tools or credentials granted) |
| signed-in | Skill availability checks (owner only; no AI tasks or credentials returned) |
| signed-in | Report a problem: your drafts, the diagnostics, the installed source and docs |
| signed-in | Your agents: list, create, settings, files, schedules, members, start and stop |
| signed-in | Reading the installed release notes (GET /v1/release-notes) |
| signed-in | Reading lists and settings (no credential is shown) |
| signed-in | Removing a Google connection |
| step-up | Adding or replacing a second factor |
| step-up | Removing a second factor |
| step-up | Managing accounts (add, remove, reset links) |
| step-up | Changing a password (your own needs your current password as well; with no second factor, only at the private address or by a reset link) |
| step-up | Making a recovery code (needs your current password as well; with no second factor yet, also a sign-in from a link or code sent to you) |
| step-up | Signing someone else out everywhere |
| step-up | Public access: status, its address, and turning it off |
| step-up | The security record |
| step-up | Confirming a password recovery destination |
| step-up | Minting a command-line token |
| step-up | Revealing a stored credential (AI source, bot token, search and media keys) |
| step-up | Changing AI sources (they hold credentials) |
| step-up | Changing the search and media keys |
| step-up | Changing the Google OAuth client |
| step-up | Hosts and runners (add, remove, drain, install an image) |
| step-up | Runner set-up script |
| step-up | Images (build, rebuild, delete, promote) |
| step-up | Machine settings (defaults, rebuild policy, memory search) |
| step-up | Backups (run, restore, delete, restore drills) and downloads of an agent |
| step-up | An agent's saved instructions from setup: reading them whole, and confirming them for a Download or Send (one may hold another file's text) |
| step-up | An agent's environment variables |
| step-up | An agent's Files tab (its home holds its config and tokens) |
| step-up | Skill instruction previews, updates and rollback (owner only) |
| step-up | Skill practice tasks using installed instructions (owner only; metered AI) |
| step-up | Folders of this machine given to an agent, and bringing in workspaces |
| signed-in | Apps in agents: which app an agent runs |
| step-up | Apps in agents: install, cancel a waiting install, update, roll back or remove (reads this machine's folders and git login) |
| step-up | Moving an agent to another machine |
| step-up | Opening the sign-in panel on an agent's browser (what is typed there is a password) |
| step-up | Keep its logins on an agent's browser, on or off (its sign-ins then outlive a restart) |
| step-up | Choosing how an interrupted move or import ends (put it back, try again, it arrived) |
| step-up | Creating the management agent |
| step-up | Bot pools (they hold bot tokens) |
| step-up | Deleting an agent |
| step-up | Sending an agent to someone here, and pushing a master's definition to its copies |
| step-up | Giving an agent a Google connection |
| step-up | Letting a person into an agent (an invitation, someone already here, web chat) |
| step-up | Confirming a change the management agent proposed |
| never | First run: creating the first account |
| never | Agent-to-agent calls (agents reach Hatchabot inside the machine) |
| never | Connecting a Google account (the consent comes back to the private address) |
| never | The private address as a QR code |
| never | Tailscale set-up (private address, HTTPS, links) |
| never | Turning public access on |
| never | Another Hatchabot moving an agent here, including checking or cancelling its move receipt on the private address |
| never | Linking another Hatchabot |
| never | Resetting someone's second factor |

Choosing **That’s me** on a Telegram or Discord pairing request also requires a fresh second factor at the public address. It confirms the linked account for password recovery.

Before sign-in (open and second-step routes) a body over 256 KB is refused
by its declared length and never read, a body with no declared length is
refused on every route, and a body that has not arrived within 15 seconds
closes the connection (the listener otherwise allows a request ten minutes,
for a signed-in upload). At the private address a route that takes no file
reads at most a megabyte, before sign-in too; only an upload, an import, a
restore and the console read more, and those are behind sign-in. The public listener holds at most 512 connections
at once; more are refused at the door, so a flood there cannot take the
process's memory or file descriptors, and with them the private address. `/v1/config` leaves out the private address and the
provider's notice there (`publicConfigView` in `src/orchestrator/reach/appConfig.ts`).

Reads of lists that show no credential are **signed-in**, so the app's home
screen works without asking for the second factor every few minutes; every
write under a machine-level group, and every read that reveals a credential,
is **step-up**. Rights are unchanged by any of this: a member is still refused
the machine's routes by the routes themselves.

One signed-in route has a machine-level part: an agent's settings
(`PATCH /v1/agents/:id`) can name folders of this machine for it to read. That
part alone asks for the second factor again at the public address, like the
Folders routes; taking folders away, and the rest of the settings, do not.

The console's WebSocket is held to the same rules as a signed-in request (the
pass, its idle limit, the second factor), counts against the request
ceilings, and so is the session `/v1/join` reads for a web-chat invitation.
When a good sign-in is refused there only for want of a second factor, the
answer says so, in the same terms as any other signed-in request of theirs
(`secondFactor`: `required`, `enrol`, `enrol-link` or `missing`). No session, a
changed cookie or a sign-in with no public pass gets the plain "Sign in to this
Hatchabot first", so it says nothing about any account. A Google sign-in made
on the join page itself is held to the account's own second factor in the same
way, for either kind of invitation: a factor the account has (or, with owner
rights, must have) counts only once a session of that same account has given it
in this browser. Each refusal comes before the invitation is used. A join also
names the account the page joins as (`account`), and is refused, unused, when
the session it carries is someone else's.
Every open socket is closed when a safeguard goes off and when public access
is turned off.

**An open console does not outlive what let it in** (`src/orchestrator/console/consoleSockets.ts`).
A WebSocket is checked when it opens and is then two sockets spliced together,
so every open one is remembered with the cookies it was opened with and judged
again by the same rules: after every request that changed something, and
every thirty seconds. It is closed when its session is over ("Sign out on
every device", the owner signing that person out, a password change or
reset, the account disabled or removed, the session's own end); at the public
address also when its sign-in was signed out, when nothing has been sent on
it for the idle time (on a guest's chat, nothing the guest sent: pings, pongs,
the console's own polls and requests refused for a guest do not count), when
the person's second factor is reset or one is removed, and when they no
longer have the standing on that agent that opened it (the agent changed
hands, a guest's web chat was switched off). This holds
at the private address too, for the session and the standing. A socket that
cannot be judged (the database does not answer) is closed.

## Turning it on and off

Before: `accounts` or Google sign-in; Tailscale installed and signed in on the
machine; MagicDNS, HTTPS certificates and the `funnel` node attribute on for
your tailnet (Hatchabot reports exactly which is missing, with the link);
`scripts/follow-channel.sh --install stable`. On Linux Tailscale takes a change
only from root or the user it has as its operator: run
`sudo tailscale set --operator=$USER` once, as the user Hatchabot runs as.

1. **Add your second factor**: ⚙ Settings → You → Second factor. For a
   passkey, do this with Hatchabot open at `https://<machine>.<tailnet>.ts.net`.
2. **Only invited people**: tick it under Settings → You → Reach it from anywhere.
3. **Turn on public access…** in the same place, or `hatchabot reach on`. It
   asks: *"This makes your sign-in page reachable from the internet."* Then it
   checks every safeguard, opens the public listener, runs
   `tailscale funnel --bg --https=8443 http://127.0.0.1:8092`, reads Funnel's
   configuration back to confirm that port and no other is public and that it
   lands on the public listener, writes `HATCHABOT_PUBLIC_ACCESS=funnel` and
   the address to `.env`, and shows the address with a QR code. If any step
   fails, the earlier ones are undone; when it is Tailscale that refuses, the
   answer and the service's log say why, in its words but for what names this
   machine or its user.

Beside "Only invited people" there is one more switch, **Let chat-only guests
in without a second factor**, off unless you turn it on ("Who needs a second
factor").

`hatchabot reach status` shows the switch, the address, every safeguard, the
guest switch, and who has no second factor yet. `hatchabot doctor` (and
`--json`) shows the safeguards too, and exits 1 when public access is on with
a safeguard off, when `HATCHABOT_PUBLIC_ACCESS` names an unknown provider,
when Funnel publishes the private port, or when a switch to "on" began and
never finished. It warns when chat-only guests are exempt, and when
`HATCHABOT_PUBLIC_SECOND_FACTOR_FOR_ALL` is set to something it ignores.

### A crash while switching

Hatchabot writes the listener and Funnel ports to a note beside its settings
before turning public access on. It publishes the note by rename and keeps
it until the switch passes its final checks and the security record says who
turned it on. Until the attempt reaches its Funnel command, the note says so:
a cleanup from it, then or after a restart, removes only what lands on the
public listener and leaves another service's entry at that HTTPS port alone.
So does an attempt whose listener cannot bind, or that Funnel's own last
check refuses before the command (a private forward found).

A Funnel forward counts as Hatchabot's only while Hatchabot holds the
listener it reaches, or when nothing answers at that address (a connect to
it is refused): then it would serve whoever opens that port next, and it is
removed. A forward to another program that listens there now is left alone:
the answer, Reach settings, `hatchabot reach status` and the doctor say so
with the command that removes it (`tailscale funnel --https=F
--set-path=M off`), and the switch is not pending for it. Hatchabot's own
forward of a switch that reached its Funnel command (`/` on its HTTPS port
to `http://127.0.0.1:<public port>`, journaled without "never reached
Funnel") is removed even when another program answers there now: Hatchabot
made the forward that now publishes that program, and the answer and the
security record say it reached another program and was removed (Off, a
failed On and a start, as before this change). A forward to one of
Hatchabot's private listeners that another program answers stays pending
with its command; while it is there, Off stays blocked and a start is
refused, whoever answers. The app's own `::` holds IPv4 too (Node opens it
for both families), so a forward to `127.0.0.1:<PORT>` with `HATCHABOT_BIND=::`
is Hatchabot's and removed. The memory search door is the exception: it is a
container Hatchabot runs, so a connect nearly always finds it answering, and
it counts by its configured address. With `HATCHABOT_EMBED_BIND` set, a
forward to that address (or, for `0.0.0.0`, any IPv4 address of this machine;
`::` there is IPv6 alone, as Docker publishes it) is removed as Hatchabot's;
unset (the default, the Docker bridge found automatically), the door has no
address to count by, so a forward to it stays pending: Off answers 409 and a
held-Off start is refused until you remove it. An Off made while public access was off with no note
journals today's target as never handed but still asks the next start for
the private check, so a service stopped in the middle of it still takes a
forward to a private listener back. A forward Hatchabot cannot judge (a host name such as `localhost`, or no
answer to the connect) also stays pending, named with its own command. A
Funnel forward on 443 to the listener for `tailscale serve` (the tailnet
address made public) is never removed by a switch: removing it may take
serve with it, so the warning gives `tailscale funnel --https=443
--set-path=/ off`, then `tailscale serve --bg http://127.0.0.1:8094` to
restore the tailnet address. **On** refuses before it writes anything when
something already listens on the public port.

While Funnel publishes the listener for `tailscale serve` (a forward to
`127.0.0.1:8094` on any HTTPS port, 443 included), the internet would reach
it as your tailnet. So each pass that reads Funnel's listing and sees such a
forward (Off, a failed On's rollback, and a status look while a switch is
pending: a note, a cleanup record, an Off nothing on disk could keep, or a
check only the mark keeps; a look with nothing pending reads no private
forwards, so a forward made by hand then waits for an Off) holds that listener
(HB-1861, `holdProxy`): its port stays bound, but every request gets a fixed
503 page ("This address is closed while Tailscale Funnel publishes it to the
internet. The machine's owner can see why with hatchabot doctor."), a request
that was waiting at its lookup included, an upgrade is refused, and the
connections open at the hold are ended, all but the one asking for the
switch, which gets its answer with `Connection: close`. A forward counts when
its address at that port may be 127.0.0.1 (`localhost`, `0.0.0.0`,
`[::ffff:127.0.0.1]`, a TCP forward), not `[::1]`, another loopback address
or a LAN address (`forwardsToServe`, which the doctor reads too). A new
connection while held is not looked up, and one still open when the hold
ends is closed then. The answer names the forward and the command that
removes it, with `tailscale serve --bg http://127.0.0.1:8094` after it for
one on 443. A pass whose listing was read and
shows no such forward lets it go, and so does a successful On. While the
listing cannot be read, or with no `tailscale` command, nothing is held: the
tailnet address stays open until a forward is actually seen. The hold is in
memory only; across a restart the start's private check refuses instead.
The app's own port is never held: it is the owner's way in. When neither the
switch note nor the database can keep the start's private check (a full
disk), the mark beside the database keeps it, written before the hold; if
not even that can be written, Off says so and the stop logs
`public.private_unkept`.

At startup Hatchabot binds its private port before changing Funnel. With a
pending note, connections accepted during rollback receive **503 starting**
even if their first request arrives after rollback. This includes WebSocket
upgrades and both loopback addresses. Recovery continues if a waiting
upgrade disconnects. The wait for recovery is bounded by
the Funnel command timeout. Retry on a fresh connection. If rollback fails,
the public listener stays closed and the owner receives a security notice
with the recovery command. A refused private forward holds private startup
until Hatchabot verifies private destinations on every published Funnel port.
A cleanup record in the database requires that check even if the settings
directory could not keep a switch note. Other rollback warnings
allow fresh private connections.
With no note, ordinary private traffic proceeds during the leftover check.
A start that holds Off (a mark beside the database) judges the public port
apart from the private ones: another program's forward there gets a notice,
and one it cannot judge or remove a warning that keeps the public listener
closed, without refusing the start. A forward to a private listener still
refuses it until it is gone, and so does a Tailscale that does not answer:
the warning says to check that `tailscale funnel status --json` answers,
and each start checks again. A machine with no Tailscale at all has nothing
in Funnel, so Off finishes there and the next start goes ahead. Hatchabot
says so only when it finds no `tailscale` command on the service's `PATH` or
at a known place (`/usr/local/bin`, `/usr/bin`, `/opt/homebrew/bin`,
`/snap/bin`, `/usr/sbin`, `/usr/local/sbin`, `/opt/local/bin`, Linuxbrew, the
Tailscale app), no tailscaled socket, no tailscaled state folder
(`/var/lib/tailscale`, `/var/snap/tailscale`, `/Library/Tailscale`: a package
removed but not purged keeps its Funnel settings there) and
`HATCHABOT_TAILSCALE_BIN` is not set. Anything else with no command that
answers is "cannot tell", and the note and the mark stay.
Off made on an install whose public access was already off, with no note,
never handed today's port to Funnel: a `/` forward on Hatchabot's HTTPS port
to a program that answers on the public port is that program's, left alone
with a notice.

**Off** and rollback suspend public admission, clear the saved setting and URL
under their current and legacy names, and read the settings back. They record
changed ports before asking Funnel to remove the old and current targets.
For each matching HTTPS handler, Hatchabot specifies both the port and the
exact mount, including `/`. Other services can keep their mounts on that port.
If the CLI cannot remove the matching mount separately, cleanup reports the
remaining forward. The service log names the mount and explains a refusal.
If a sibling loses publication, restore it from its original configuration
and verify its URL externally. A failed target stays in the note across
restarts and further port changes.
The public listener closes before a completed cleanup removes the note. An
Off request made through the public address can receive its own response.

When the note cannot be written or read (the settings folder is read-only, or
the note is unreadable), the decision and the targets it could not take are
kept in the database beside the data instead. While they are there, each
start tries the cleanup again and keeps the public listener closed even if
the saved setting still says `funnel`, **On** is refused, and the doctor says
Off has not finished. Each status look tries again too. While the decision
is held, the note, like the database, keeps every target: those still
published unmarked, and those whose removal has been verified marked as such
(today's included, which each retry adds again). Later retries turn off only
what lands on the public listener at a marked target, so a service published
on that HTTPS port meanwhile stays. A note written before the mark counts as
never verified. They go once the settings are cleared and read back and
every target's removal is verified. With no settings file at all, create an
empty one, then run `hatchabot reach off`.

- **Off on a full disk.** If the switch note, database and settings all
  refuse a write, the running service holds Off in memory. It retries
  cleanup on a status check and at shutdown. Free space and run
  `hatchabot reach off` to finish. The stop logs `public.off_unkept` if
  it still cannot keep the cleanup targets or verify the settings are off.
  While it holds Off, the service also tries to create an empty mark
  beside the database. If it succeeds, a crash leaves the mark in place.
  Each subsequent start keeps the listener closed even with Funnel saved
  as on. Reach settings and `hatchabot doctor` explain the hold. The
  machine owner can restore access at the private address with **Turn on
  public access** or `hatchabot reach on`. A confirmed On clears the
  mark after the final safeguards pass. Requests stay closed until the switch
  finishes. Before releasing the last mark, On records the startup check in its
  switch note. A crash with only that note left still requires verification.
  Startup checks Funnel against the private app, proxy, management
  and embed ports before admitting traffic. If it cannot verify those ports,
  it stops and reports the cleanup needed.
  New marks use the database’s real path. Startup reads PID-only marks from
  older releases beside the configured path, beside the real database and
  beside the standard pre-migration database link. If an older version used
  a custom symlink in another directory, finish Off using that path before
  changing the configured database path.
  If downgrading to a release before this fix, finish Off and check the
  saved settings first. Older releases can reopen despite a mark.
  If even the empty mark cannot be created, Off warns that a restart can
  turn public access back on. The doctor can then see only the saved
  setting. Finish Off before restarting, or comment out
  `HATCHABOT_PUBLIC_ACCESS` and `HATCHABOT_PUBLIC_ACCESS_URL` first.
- **A record that cannot be read** (damaged, or from a release with other
  ports) keeps public access off for good: Off cannot tell what it was meant
  to remove. Run `tailscale funnel status` and verify the destination of each
  published mount. Remove the individual mounts that reach Hatchabot’s public
  or private listeners and confirm that the other services still answer. Then stop Hatchabot, delete the record
  (`sqlite3 data/hatchabot.sqlite "DELETE FROM public_cleanup"`, or the
  database `HATCHABOT_DB` names) and start it again.
- **Restores and downgrades.** A database restored with such a record, or one
  that still has it after a downgrade and a later upgrade, finishes that Off
  at the next start: public access turned on meanwhile is turned off again,
  with a `public.recovered` entry in the security record. Turn it on again.
  A release before this one ignores the record.

**If cleanup is incomplete**, use the private address. Check that the note
beside the settings is a readable regular file containing the original ports.
A symbolic link, FIFO or directory there requires repair. Off can still clear
the settings and remove today's target. Once the note is readable,
`hatchabot reach status` or `hatchabot reach off` retries cleanup. If Funnel
keeps a forward, follow the displayed command. If the remaining forwards
need different commands or their HTTPS port is uncertain, use
`hatchabot reach off`. After an incomplete Off, Settings keeps the warning
and **Retry cleanup** until status reports a completed rollback or confirms
Off after a successful retry.

With public access off and no note, startup and Reach status also
check for an existing Funnel entry pointing at the configured public port,
and remove each entry that lands there, on whichever HTTPS port. Another
service published at Hatchabot's own HTTPS port is left alone.
A successful removal appears in the security record as
`public.funnel_leftover`. The doctor reports the forward. Reach status or
`hatchabot reach off` lets the service clean it up under the switch lock.

**Port 8443.** The public address is `https://<machine>.<tailnet>.ts.net:8443`.
Funnel allows 443, 8443 and 10000; 443 is left to `tailscale serve`, your
private tailnet address. `HATCHABOT_PUBLIC_FUNNEL_PORT=443` gives a shorter
address at the cost of the private HTTPS address on that port.

**What else is on that port.** Funnel opens a whole address and port, not one
path of it. A program you serve there for your tailnet only
(`tailscale serve --https=8443 --set-path=/photos …`) would be on the internet
with Hatchabot, so **On** is refused while there is one (HB-2109): the refusal,
Reach settings and `hatchabot reach status` name it, with another port for the
public address (`HATCHABOT_PUBLIC_FUNNEL_PORT=10000`) and the commands that
move the program to a port Funnel cannot open. A program that has the address
itself there (`/`), on the tailnet or public, stops On too: Funnel's command
would take it (HB-2057). A listing Tailscale does not
give is a refusal too. Hatchabot's own leftover forward does not stop On, nor
does a path that is public already. The port is judged again after Funnel's
command: a program that came there in between is taken off the internet at
once, and On is taken back.

An On from a release before that may have made a program public. Hatchabot
cannot tell it from one you published there yourself, so it turns nothing off:
Reach settings, `hatchabot reach status` and `hatchabot doctor` name each one
with the commands that move it, and the next start puts one notice on the
machine owner's home screen (`public.beside` in the service log). After Off,
Funnel stays on for that port while the other program's path is there: the
answer names what is still public, and the `tailscale serve` command that
keeps it on your tailnet only. Giving the public address another port does not
take the program off the internet: turn public access off and run that command
first, then change the port. Until then the old port is still looked at, since
Hatchabot's forward is there.

Settings: the "Public access" group of `.env` (`src/config/envCatalog.ts`).

## What Funnel sees, and what it does to your address

- Tailscale's relay passes the TLS stream to this machine without decrypting
  it (Tailscale's documentation: "Funnel relay servers do not decrypt the
  traffic"). The certificate's key is on this machine. Tailscale sees the
  visitor's address, the time and the volume; it does not see pages or
  passwords.
- The address is Tailscale's: `<machine>.<tailnet>.ts.net`, not choosable.
  Certificates for it are public (Certificate Transparency), so the name is
  discoverable by anyone who looks: expect scanners at the sign-in page.
- Funnel has bandwidth limits Tailscale does not publish or let you change.
- On a Mac, Funnel needs the open-source Tailscale, not the App Store app;
  and a Mac has no channel timer, so safeguard i keeps public access off there.
- **HSTS.** The public address sends `Strict-Transport-Security` for a week.
  That applies to the whole host name on every port, so a browser that has
  visited the public address will insist on HTTPS for
  `http://<machine>.<tailnet>.ts.net:8080` too and fail there. Use the
  private HTTPS address (`tailscale serve`) or the machine's LAN name or IP
  on that browser.

## What is NOT protected

- **A vulnerability in OpenClaw's gateway behind a signed-in guest.** A
  web-chat guest reaches an agent's gateway through Hatchabot's proxy, cut
  down to what a chat needs. A flaw in the gateway that a guest's allowed
  messages can trigger is reachable by every invited guest, and now from the
  internet. Invite people you trust; keep agents with machine access for
  yourself.
- **A flaw in Hatchabot's own sign-in or session code.** Everything before
  the sign-in (the page, the sign-in forms, the join pages) is reachable by
  anyone. This is the reason for safeguard i.
- **Denial of service.** The ceilings bound what one address and all visitors
  together can ask for; they do not stop a flood from many addresses, and
  Funnel's own limits are Tailscale's. The public listener's connection limit
  and the 15-second limit on a sign-in form keep such a flood from reaching
  the private address; they do not keep the public one usable under it. Locking people out of the **public**
  address is cheap: someone who knows a username can keep that account
  locked there, and about a hundred failed sign-ins per fifteen minutes from
  a handful of addresses trip the ceiling that refuses every public sign-in
  for the rest of the window. Neither touches the private address or
  sessions already signed in. (The ceiling is what bounds password guessing
  spread across accounts; `HATCHABOT_PUBLIC_FAILS_CEILING` sets it, to 10,000
  at most: as many sign-in counts as are kept at once.)
- **A stolen signed-in device.** A browser already signed in, within its idle
  time, is that person. The step-up limits what it can do without the second
  factor: credentials (also the agent's Files tab, whose home holds its
  tokens), hosts, images, backups, accounts. It does not protect their
  agents' settings, core files and chats, and an owner's OpenClaw console is
  a shell in that agent's container. "Sign out on every device"
  ends it.
- **Chat-only guests, if you exempt them.** With "Let chat-only guests in
  without a second factor" on, a guest's password alone opens their chats
  with your agents from the internet: what they said, what the agent
  answered, and the right to say more as them. It opens nothing else (no
  agent of their own, no console shell, no settings). Off, nobody with a
  password gets in without a second factor.
- **Google accounts without owner rights have no second factor here.**
  Google is their sign-in and their second step; this Hatchabot does not ask
  for more unless they add a factor themselves. A member whose Google session
  is open on a borrowed laptop is that member here.
- **"Forgot password?" can be used up from the internet.** Someone who knows
  a username can spend its three public asks a day. The person gets up to
  three real reset links on Telegram and is not locked out of anything: the
  private address, their recovery code and a reset link from the owner all
  still work.
- **Invitation codes.** `/join/<code>` pages and account invitations work by
  code alone, by design, and are now reachable from the internet. The codes
  are random and expire; they are still bearer links: whoever holds one can
  use it.
- **The OpenClaw console** opens under `/v1/agents/:id/console-ui/`. Hatchabot
  serves the image's verified page with a console-specific policy. Legacy
  console bookmarks under `/v1/agents/:id/ui/` redirect after sign-in.
- **Malware on the machine itself**, or anything else that can connect to
  `127.0.0.1:8092` directly: it is treated as public (the least trust), and it
  can pick its own address for the per-address limits. The per-account
  lockout and the ceilings do not depend on the address.
- **This machine's other services.** Funnel publishes one port. Anything else
  you publish with `tailscale funnel` yourself is yours; `hatchabot doctor`
  fails if that is Hatchabot's private port.

## Not verified yet (needs a real tailnet, with the owner present)

Everything above was built and tested against a stand-in for the `tailscale`
command and a real second listener on loopback. These have **not** been run
against Tailscale itself.

### Before the trial: the owner's account, and safeguard i

**The trial starts with the owner's own account**, at the private address,
before Funnel is touched:

0. The owner signs in at the private address and adds a second factor
   (Settings → You → Second factor): an authenticator app, and if a passkey
   is wanted, one made at `https://<machine>.<tailnet>.ts.net` **with user
   verification** (a PIN or biometric: required for owner rights). Save the
   backup codes. Then check `hatchabot reach status`: safeguard b names the
   owner's factors, and the list of people with no second factor is what the
   owner expects. Every other password account will be stopped at the public
   address until it has one, so decide now who gets a reset link, and whether
   chat-only guests are to be let in without one (the default is no).

**Safeguard i refuses on this machine as it is set up.** It requires the
channel timer to follow `stable`. This machine (the Spark) follows **every
tag**: it is where each release is deployed before it is promoted. So
`hatchabot reach on` answers "The channel timer follows …, not stable" here,
by design, and nothing in the code lets a trial around it. The options, none
chosen here:

- **Run the trial on a machine that follows `stable`**: a clean install or a
  VM joined to the tailnet, with `scripts/follow-channel.sh --install stable`.
  The Spark is not changed. The branch must then be what `stable` points at
  on that machine, or be deployed there by hand with the timer left on
  `stable` (the safeguard reads the timer, not the version running).
- **Put this machine on `stable` for the trial**
  (`scripts/follow-channel.sh --install stable`) and back afterwards. It
  stops taking every tag meanwhile, and the timer may move it to the
  promoted release, away from the branch under trial, unless that is also
  arranged.
- **Move this machine to `stable` for good**, and try unpromoted tags
  somewhere else. Then it could keep public access on after the trial.
- **Add a deliberate, named exception** for a trial (a setting, off by
  default, recorded and failed by the doctor). Not built: it would be a way
  to run a public machine that does not take promoted fixes on its own,
  which is what safeguard i exists to prevent.

### The checklist

1. On a disposable configuration, publish two fixture services on HTTPS 8443,
   one with `--set-path=/` and one with `--set-path=/other`. Verify both paths
   answer externally. Run `tailscale funnel --https=8443 --set-path=/ off`.
   Check that the root handler is gone, `/other` still answers externally,
   `AllowFunnel` still lists that address, and the Serve entry on 443 is intact.
   If the client refuses the scoped command, leave the configuration in place.
   Then serve a third with `tailscale serve --bg --https=8443 --set-path=/third …`:
   Funnel is off for the port, and its paths stay on the tailnet. Hatchabot
   takes a port off the internet that way when a program came there during On.
2. The shape of `tailscale funnel status --json` (the `AllowFunnel`, `Web`,
   `TCP` fields this reads to confirm what is public and where it lands).
3. The fields of `tailscale status --json` used to report what is missing
   (`CurrentTailnet.MagicDNSEnabled`, `CertDomains`, `Self.CapMap` /
   `Self.Capabilities` naming `funnel`), and the wording of Funnel's own
   refusal and its link.
4. What tailscaled sends to the backend for a Funnel request:
   `X-Forwarded-For` as the visitor's address (read from Tailscale's source,
   `ipn/ipnlocal/serve.go`, not from its documentation, which does not
   mention it), `X-Forwarded-Host`, and that no `Tailscale-User-*` header is
   present. The limits and the notices use the address; the host check uses
   `X-Forwarded-Host`; neither affects the trust class.
5. A real browser at the public address, **as the owner first**: sign-in, the
   second-factor prompt, a passkey made at the private HTTPS address used at
   `:8443` (same host, different port: the RP ID allows it, the origin list
   includes it) and that the browser really asks for the PIN or biometric,
   the page under the content security policy (the `console` live test's C0
   checks that one each release: docs/live-tests.md), the console and web chat
   through Funnel (WebSockets), HSTS's effect on the plain-HTTP tailnet
   address. Then that the owner's reset link and recovery code are refused
   there with the plain message, and work at the private address.
6. Then a member: one with no second factor is stopped and told what to do;
   a reset link from the owner lets them add one within half an hour; a real
   authenticator app scans the QR code; a real passkey (platform and
   security-key) goes through enrolment and sign-in.
7. If guests are to be exempt: the switch at the private address, a guest's
   chat with a password alone, and that nothing else works for them.
8. The new-device notice arriving on Telegram through a real bot, once, and
   not again for a second new browser inside ten minutes; "Forgot password?"
   from the public address sending one link and no second one within the
   hour.
9. Automatic-upgrade detection against a real installed channel timer (see
   "safeguard i" above for this machine).
10. Behaviour across a restart with public access on (the listener reopening,
    Funnel's entry persisting), across a Tailscale restart, and across a
    `kill -9` in the middle of `hatchabot reach on` (the next start turns it
    back off and removes Funnel's entry: "A crash while switching").
11. That a Funnel started by hand without `--bg` (`tailscale funnel 8080`)
    appears in `tailscale funnel status --json` under `Foreground`, as
    Tailscale's source (`ipn.ServeConfig`) says: safeguard d and the doctor
    read it there since the second review.
12. That tailscaled opens one connection to the public listener per request in
    flight (the 512-connection limit assumes it), and that a console's
    WebSocket through Funnel stays up while idle (Funnel's own timeouts).

## Open

Fixed from the second review's low list on 2026-10-01 (its numbers): (1)
clearing your own second factor at the private address asks for the
password; (5) misses on `GET /v1/invites/:code` are counted; (7)
`GET /v1/second-factor` shows no factor ids or last-used times before the
second factor is given; (8) the new pages put addresses in data attributes,
not in script strings; (11) passkey user verification is required for
accounts with owner rights. **The other items of that list are still open**;
they are in the review's report and are not restated here.

Known, and left as they are:

- **The limits added on 2026-10-01 live in memory.** The public
  "Forgot password?" counts and the new-device notice counts start again when
  the process restarts. "A link that is still good is never replaced" does
  not: it reads the database.
- **`known_devices` grows by a row for each sign-in from a browser without
  its device cookie.** The notices are limited; the table is not pruned
  (reads take the newest fifty).
- **The passkey challenge names the account's credential ids before the
  second factor is given** (`POST /v1/second-factor/challenge`): a
  non-discoverable passkey cannot be asked for otherwise. Someone holding
  only the password learns those ids, and nothing else about the factors.
- **An owner's passkey made before user verification was required** and
  unable to verify its user is no longer accepted at the public address. The
  owner uses their authenticator app or a backup code, and replaces the key.
- **A chat-only guest reads through the signed-in class's GET routes.** Each
  route shows only what is the caller's, which for a guest is the agents they
  chat with; the allow-list is by class and method, not route by route.
- **The public trial has not happened**: everything under "Not verified yet".
