# Real per-user identity — scope

Step 1 of the GCP plan. Replaces the single shared password with accounts, on
a path that keeps local-only installs working exactly as they do today.

## Why now

Everything downstream assumes it: Cloud Run exposure (a shared password on
the public internet is a non-starter), the "full invite" tier (an invitee who
can log in), per-user AI profiles and billing, and the phone app (which wants
token auth, not a cookie minted from a shared secret).

## Provider choice

**GCP Identity Platform** (Firebase Auth's GCP face). Email/password +
Google sign-in out of the box, ~50k MAU free, and verification is just
"validate a JWT against Google's public JWKS" — no vendor SDK required
server-side, and the web app can log in through Identity Platform's REST API
(`accounts:signInWithPassword`), keeping our single-file no-build page.

## Design

### Auth modes, not a rewrite

`auth.ts` has a mode switch (env: `HATCHABOT_AUTH=password|accounts|identity`):

- `password` — one shared password, no accounts. Still offered by the
  installer, no longer its default (2.29.0). A home install never needs a
  Google project either way.
- `accounts` — **local accounts, shipped in 1.8.0**: several people, each
  with their own username and password in this installation's database
  (scrypt-hashed). No cloud project, nothing to register — the reason it
  exists is that the identity-mode Google setup is expert-level, and a
  household that just wants separate logins shouldn't need it. Each
  account's id is its owner id, so isolation is the same as identity mode's.
  Account #1 is the host owner: it adopts what password mode owned, and it
  is the only one that can add, reset or remove accounts. See "Accounts
  mode" below.
- `identity` — `Authorization: Bearer <ID token>` verified against the
  project's JWKS (issuer + audience + expiry + signature). The session
  cookie mechanism stays for the browser; it just gets minted from a
  verified token instead of the shared password.

### Changing sign-in mode on an existing install

A shared-password install supports two hand-overs. In **Settings → You → Turn
on family accounts**, account #1 takes over the stand-in owner's data. To
switch to Google sign-in, configure identity mode and set
`HATCHABOT_OWNER_EMAIL` first. The hand-over happens when that owner signs
in with their verified Google address.

Either hand-over ends personal CLI tokens issued under the shared password.
The new owner sees the count on the home screen, including when an upgrade repairs leftover shared data. Sign in and
make a replacement in **Settings → Security → Access tokens** for each client.
Existing Telegram, Discord and Slack chats keep working. Open owner pairing windows close. Confirm a carried-over Telegram or Discord ID in **Settings → You** before it can receive reset links, or pair it again as yourself.
Agent call tokens and peer move tokens keep their limited permissions.
If the installation switched on an older release, the token list has no record
of which tokens came from the shared owner. Revoke any you cannot account for
in **Settings → Security → Access tokens**.

Switching from identity mode to local accounts is unsupported. This applies
to both Google sign-in and Identity Platform email/password. Hatchabot
checks who owns the local machine, agents (including stopped and archived
agents), AI sources and connections, and who was recorded to receive a
hand-over. Deleted agents kept for usage history and membership on someone
else's agent do not count as ownership.

If any of those owners is an identity account, **Turn on family accounts**
explains why it cannot switch. The shared password still works. If you
set `HATCHABOT_AUTH=accounts` by hand, Hatchabot refuses at startup.
Set `HATCHABOT_AUTH=identity` again, restore the original project and
sign-in settings (including the Google OAuth client ID if configured), and
restart. To offer local passwords alongside identity sign-in, keep identity
mode and set `HATCHABOT_LOCAL_ACCOUNTS=1`. Each account keeps its own data.

### Principal plumbing

`ownerIdOf()` returns the verified principal's uid (in password mode, the
single local owner). Every store query already filters by `ownerId` —
the schema needs no change, which is the payoff of having threaded ownerId
from day one.

### Migrating a dev-owner install

Before switching to identity mode, set `HATCHABOT_OWNER_EMAIL` to the
installation owner's Google address. That account must sign in with its
verified Google identity before it can receive the installation's data.
A member signing in first, or owning an earlier source, does not become
the owner. Without an established owner or this setting, the data stays
under `dev-owner` and the service log explains what to configure.

An existing hand-over record or an already-owned local host keeps its
owner; changing the setting does not transfer an owned installation.
The selected account is recorded before the hand-over, so failures and
restarts cannot give another account the data. Agents, profiles, hosts,
connections and the other owner-scoped rows move together. In accounts
mode, the first local account's host-owner flag still selects the owner.

Upgrading runs a one-time repair for legacy `dev-owner` leftovers when
the recorded owner or local host identifies their owner, even when other
legitimate accounts own data. Later rows created under `dev-owner` are
not repeatedly swept. If ownership is unknown, configure the Google
owner address and sign in; the repair does not guess from asset age.

### Members become accounts (full invites)

Per the invite-tiers decision: membership (agent-scoped chat access) stays
distinct from accounts (system login). The lightweight Telegram invite is
untouched. The full invite becomes: invite link → invitee signs in/up via
Identity Platform → membership binds their uid → role-scoped API access
(`user` members: see their agents, chat links, leave; no lifecycle controls).
Each route checks the caller's role on the agent it is asked about
(`ownedAgent`, `visibleAgent`, `Store.accessRole`): the owner, a member, or
nobody. Who may call each one is listed in `test/fixtures/route-callers.txt`,
which a test asks every route.

### CLI and phone app

Both are token clients. CLI: `hatchabot login` does the REST sign-in, stores
the refresh token in `~/.config/hatchabot/env`, refreshes ID tokens as
needed; `--password` keeps working against `password`-mode installs. The
phone app follows the identical flow — that's the point.

## Phases

1. **Seam** — ✅ shipped 2026-08-01. `HATCHABOT_AUTH=password|identity`
   (`authModeFromEnv`; password is the fallback when unset, the installer writes accounts; identity mode refuses to boot until
   phase 2 rather than silently serving an unauthenticated install).
   `src/api/principal.ts` owns the caller: auth sets `req.principal`, routes
   read `ownerIdOf(req)` instead of sniffing the legacy header, and every
   by-id route resolves through `ownedAgent(req, id)` so a foreign agent 404s
   (previously ownerId scoping existed only on list routes — the audit's
   finding 8). Sessions are now bound to a hash of the current password, so
   rotating `HATCHABOT_PASSWORD` invalidates outstanding 30-day cookies.
   Covered by test/auth.test.ts.
2. **Identity mode** — ✅ shipped 2026-08-01. `src/api/signIn/identity.ts` verifies
   ID tokens against Google's securetoken certs (no Admin SDK, no service
   account); `auth.ts` accepts Bearer tokens per call and mints a session
   cookie from `POST /v1/session`: 14 days (`HATCHABOT_SESSION_DAYS`), where
   it ended with Google's own token, about an hour, before v2.98.0. Web login does Google (GIS credential →
   `signInWithIdp`) and email/password via the Identity Toolkit REST API;
   `hatchabot login` stores a refresh token 0600. `/v1/config` (open in both
   modes) tells the login screen which mode to render.
   Configured via env: `HATCHABOT_GCP_PROJECT`,
   `HATCHABOT_IDENTITY_API_KEY`, `HATCHABOT_GOOGLE_CLIENT_ID`.
3. **Migration** — ✅ shipped 2026-08-01. `Store.adoptLocalOwnerData` re-keys
   agents/profiles/hosts/memberships/invites from `dev-owner` to the first
   real account that signs in, in one transaction, and refuses if any real
   account already owns data here (so it can only happen once).
4. **Roles** — ✅ shipped 2026-08-01. `Store.listVisibleAgents` /
   `Store.accessRole` grade every caller as owner / member / no-access;
   `visibleAgent()` gates read-only surfaces while everything that changes an
   agent (lifecycle, files, snapshots, members, export, bot token, gateway,
   delete) stays on `ownedAgent()`. The agent list reports the viewer's
   `role`, and the app renders members a chat-only card. Full invites:
   `POST /v1/join` accepts an optional `idToken`, and the join page offers
   Google sign-in — signing in keys the membership to the account so the
   invitee can log in and see the agent; skipping it keeps the old
   Telegram-only membership. Covered by test/roles.test.ts.

Each phase lands green on a real installation before the next; nothing
requires Cloud Run to exist yet.

## Non-goals (for now)

- Multi-owner *hosting* (several families on one control plane) — the data
  model supports it once ownerId is real, but pricing/isolation questions
  come with the cloud step, not this one.
- SSO providers beyond Google/email.
- Token-gated agent-to-agent APIs.


## Accounts mode — local logins, no cloud (1.8.0)

**The installer's default since 2.29.0.** An install that started with a
shared password switches from **⚙ Settings → You → Turn on family accounts**:
the owner picks a username, becomes account #1 and adopts everything, and the
service writes `HATCHABOT_AUTH=accounts` and restarts itself — no terminal, and
no first-run window, because the account exists before the mode changes. By
hand: set `HATCHABOT_AUTH=accounts` in `.env` and restart.

- **First run** shows "create the first account" — nobody can sign in yet, so
  the bootstrap route is open exactly until account #1 exists, the same trust
  window as the password screen on a fresh install. That account becomes the
  **host owner** and adopts every row a password-mode install already owned.
- **More people**: ⚙ Settings → You → *Accounts on this machine* → add a
  username and password, tell them out of band, and they change it themselves
  from the same tab. Each account sees only its own agents; sharing an AI
  source (the Shared toggle) is what lets them spend your plan.
- **Passwords** are scrypt hashes with a per-account salt. The hash also seeds
  the session signature, so changing or resetting a password signs that account
  out everywhere — and only that account.
- **Failures are throttled** per client (`HATCHABOT_LOGIN_FAILS_PER_WINDOW`),
  and a wrong username and a wrong password give the same answer, so the login
  form is not a username oracle.
- **Removing an account** is refused while it still owns agents — they would
  become unreachable, since every query scopes by owner. Delete or hand them
  over first. The host owner can't be removed at all.
- **The CLI** uses a token (⚙ Settings → Security → access token), not the
  password: `hatchabot login --token <tok>`.

### Adding someone (1.11.0)

⚙ Settings → You → **Invite someone** → a username. You get a one-time link
that expires in 48 hours; they open it, choose their own password, and are
signed in. You never invent a password or send one through another app, and an
unclaimed invitation shows in the roster with a **Copy invitation** button.
One past its time says so, with **Send a new invitation**.

The same panel offers **"Share my AI source with them"**, ticked by default —
the step everyone forgets. An account with no source can do nothing, and the
first thing it used to meet was a raw validation error. (A machine-login source
is never shared automatically; that one hands over this machine's own Claude
login and keeps its separate confirmation.) A source already shared meets the
tick, so nothing more is shared; otherwise the invitation names the source it
shared, or says that it could not share one.

A member whose account has no source now sees a short page saying so, with the
one sentence to send their host owner — not the owner's setup wizard telling
them to run `claude setup-token` on a machine they have no access to.

### Google and local accounts together

`HATCHABOT_AUTH=identity` plus `HATCHABOT_LOCAL_ACCOUNTS=1` runs both: the owner
signs in with Google, everyone else gets an invitation link and a password. The
login screen shows the Google button and the username form. Nobody bootstraps on
such an install — Google owns account #1 — so the bootstrap route answers with
that, rather than a bare 401.

This is the shape for a household where one person can manage a Google project
and nobody else should have to.

A Google sign-in and a password account are always two accounts, each with its
own agents, sources and settings, even when the password account's username is
the same email: Hatchabot never joins them by address. The share picker
(Sharing → Members) marks each person Google or password for that reason.

### No public sign-up, on purpose

The login screen has no "create an account" button once account #1 exists.
Anyone who can reach the page — everyone on the tailnet, everyone on the wifi
of a laptop install — would otherwise mint themselves an owner scope and start
creating agents on your AI plan. Accounts are handed out by the host owner in
⚙ Settings → You instead.

### Getting back in

| Situation | Path |
|---|---|
| Someone forgot their password | Host owner → ⚙ Settings → You → **Send a reset link** — one use, 48 h, they choose their own |
| Anyone, including the host owner, with a linked Telegram | **Forgot password?** on the sign-in page → a one-use link, valid 15 minutes, sent to that Telegram through a bot it has talked to |
| You want to change your own | ⚙ Settings → You → **Your password** (needs the current one) |
| **Anyone with their recovery code** — the host owner above all | Sign-in page → **Use a recovery code** → username, code, new password. One use; a new code is shown at once |
| Locked out with no Telegram and no code | On the machine: `hatchabot accounts reset-password <username>` (prompts for the new one) |

**Recovery codes.** The first account gets one the moment it is created,
shown once with *Copy* and *Download*; anyone can make one (or replace theirs)
in ⚙ Settings → You, which asks for the current password so a borrowed session
cannot mint one. A code is 20 characters in four groups from an alphabet with no
look-alikes (about 100 bits), stored only as a scrypt hash, and spent on use;
using it ends every other session and issues the next code in the same step.
Every failure gets the same answer in about the same time, and the route shares
the sign-in throttle.

The Telegram path proves identity by possession of an account already bound to
that person; the recovery route answers identically whether or not an account
exists, and limits each username to one request per five minutes. The last row
is deliberately a local command: with nothing else to prove ownership, *write
access to the database* is the proof — the same trust level as editing
`HATCHABOT_PASSWORD` in `.env`.
`hatchabot accounts` on its own lists who exists.
