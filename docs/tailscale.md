# Off-LAN access via Tailscale

> **Inviting someone who isn't on the tailnet?** They don't need Tailscale at
> all: send them the agent's Telegram link (shown in the Invite dialog). When
> they message the bot, a "wants to talk" card appears in the app; **Let them
> in** makes them a member and the bot sends the shared-memory disclosure as
> its first message. Tailscale is only needed for someone to open Hatchabot's
> web pages, including the classic invite-link join flow below.

With any sign-in on (accounts, identity, or a password), Hatchabot's control
plane binds `0.0.0.0:8080` on the host; in password mode with no password it
deliberately binds `127.0.0.1` only, since every request would be treated as
the owner. Tailscale turns
that into "reachable from anywhere, by exactly the people you choose" without
opening a single port to the internet. This is the family-scale access story:
the invite flow works from a phone on cellular, not just your wifi.

## What you get

- Once Tailscale is up, the machine has a stable MagicDNS name like
  `<your-machine>.<your-tailnet>.ts.net`.
- The app is then reachable tailnet-wide at
  **http://<your-machine>.<your-tailnet>.ts.net:8080** — no ports opened.
- `HATCHABOT_PUBLIC_URL` in `.env` makes invite links use that address, so a
  link minted while you browse localhost still works from an invitee's phone.

## Getting another person on (e.g. the invitee)

Tailscale's free Personal plan covers 3 users / 100 devices — enough for the
family case.

1. They install the Tailscale app (iOS/Android) and create an account.
2. You invite them to your tailnet: https://login.tailscale.com/admin/users →
   **Invite users**. (Alternatively, share only this machine:
   admin console → Machines → `<your-machine>` → **Share**.)
3. They accept, toggle Tailscale on. Done — your invite links now open on
   their phone, and Telegram chat with the agents works regardless (Telegram
   is public infrastructure; Tailscale is only needed for the Hatchabot pages).

## Optional upgrade: HTTPS via `tailscale serve`

Plain HTTP on the tailnet is private (WireGuard-encrypted end to end), but
browsers still treat the origin as insecure — e.g. one-tap clipboard copy is
disabled. `tailscale serve` puts a real HTTPS cert in front:

```sh
# one-time, needs your password / admin rights:
sudo tailscale set --operator=$USER     # let your user manage serve
tailscale serve --bg http://127.0.0.1:8094
```

Port 8094 is Hatchabot's listener for `tailscale serve`
(`HATCHABOT_PROXY_PORT`, on 127.0.0.1 only; `src/api/proxyListener.ts`).
Every tailnet device arrives through serve from 127.0.0.1, so the address
Tailscale adds to `X-Forwarded-For` is the only thing that tells two devices
apart: Hatchabot reads it there and nowhere else, and reads the last value,
the one Tailscale set (since Tailscale 1.40 it replaces whatever the client
sent; `ipn/ipnlocal/serve.go`, `addProxyForwardedHeaders`). So each device
has its own sign-in limit, and on port 8080 nothing on this machine can
choose one by sending that header (HB-1239, HB-1435). Even on 8094 the
header is believed only from a program of a user other than Hatchabot's
own: tailscaled runs as root, so it is; an agent's container, which reaches
this machine's loopback through programs of Hatchabot's own user under
rootless Docker or Docker Desktop, is counted as itself. Tailscale itself
running as your own user (a `tailscaled --tun=userspace-networking` you
started) is not believed either: every device then shares one sign-in
limit, and `hatchabot doctor` says so. Run tailscaled as root (its system
service), or list its uid in `HATCHABOT_PROXY_TRUST_UIDS` (then every
program of your user can choose its limit there). A tailscaled without a
TUN device (userspace networking, as the official Tailscale container runs
unless `TS_USERSPACE=false`) dials 127.0.0.1 for any tailnet connection to
this machine's own address, so any device on your tailnet can open port
8094 itself, as tailscaled, and name its own address there; `hatchabot
doctor` warns. Run it with a TUN device (`/dev/net/tun`).

**On a Mac** the header is not believed yet, whichever Tailscale app runs,
so every device on your tailnet shares one sign-in limit there, and
`hatchabot doctor` says so. Run as your user, `lsof` sees only your own
programs, one after another, so root's connections (the Standalone app's)
are never found; Hatchabot asks it which program holds the other end of a
connection only when your uid is listed in `HATCHABOT_PROXY_TRUST_UIDS`. The
App Store app runs as you; listing your uid believes your own programs'
connections, that app's but also every other one's, an agent's container
under Docker Desktop included. A connection `lsof` does not find, or one
that closed while it looked, is not believed.

**Set up before 2.192.0**, with `http://localhost:8080`? At each start
Hatchabot points serve's entries that land on its own port at 8094 instead,
on the same address and path. A Funnel entry and a `tailscale serve` running
in a terminal are left as they are, and so is an entry that does not reach
Hatchabot's own listener: with `HATCHABOT_BIND` set to an address on your
network, `127.0.0.1:8080` is another program's. The setup guide and
`hatchabot doctor` then say so, never offer to turn serve on over it, and give
the command that serves Hatchabot beside it on another HTTPS port,
`tailscale serve --bg --https=8444 http://127.0.0.1:8094`; Hatchabot's tailnet
address is then `https://<its name>:8444`. 8444 is a port Funnel cannot
publish, so public access (on 8443) never touches it. The same goes for any
other program that has your tailnet address itself (443, `/`), whatever port of
this machine it answers at, and for what Tailscale Funnel publishes on 443:
**Turn on HTTPS** names it and leaves it there (HB-2057). It is refused too
while `tailscale serve status --json` does not answer. An entry of the other
program's on another port or under a path leaves 443 free, and **Turn on
HTTPS** serves Hatchabot there as before. Where Tailscale refuses (a Linux user who
is not its operator), the log, `hatchabot doctor` and the setup guide say so
and give the command, `tailscale serve --bg http://127.0.0.1:8094` (with
`sudo` if Tailscale says access denied); the setup guide's **Move it to port
8094** does the same. Hatchabot never moves serve, or turns it on, while its
listener for it is not open (another program has the port, say): it leaves
serve as it is and says why, in the log, `hatchabot doctor` and the setup
guide. Set `HATCHABOT_PROXY_PORT` to a free port and restart.

If the second command mentions enabling HTTPS certificates: admin console →
**DNS** → *Enable HTTPS*, then rerun it. Afterwards the app lives at
`https://<your-machine>.<your-tailnet>.ts.net` (no port), and `.env` should switch to:

```
HATCHABOT_PUBLIC_URL=https://<your-machine>.<your-tailnet>.ts.net
```

`serve` proxies 443 → 127.0.0.1:8094, the same app, so everything that
talks to `http://localhost:8080` directly (the CLI, cron scripts, the ops
door) keeps working unchanged, and cert renewal is Tailscale's problem. If you're
using Google sign-in, add the new `https://…ts.net` origin to the OAuth
client's authorized JavaScript origins in the GCP console — the old
`http://…:8080` origin stops matching.

**No tailnet?** The server also speaks TLS natively: point
`HATCHABOT_TLS_CERT` / `HATCHABOT_TLS_KEY` at PEM files in `.env` and it
serves HTTPS itself (both or neither — half-configured refuses to boot),
then `systemctl --user restart hatchabot`. You own the cert lifecycle on
that path.

## Funnel: a public address, off by default

`tailscale funnel` publishes a port to the open internet, so invited people
need no Tailscale app. Hatchabot does not turn it on by itself, and **do not
run `tailscale funnel` against port 8080 by hand**: everything arriving on
that port is treated as this machine, your LAN or your tailnet, so internet
visitors would get that trust with none of the safeguards. `hatchabot doctor`
fails if it finds Funnel pointed there.

The supported way is **"Reach it from anywhere"** (⚙ Settings → You, or
`hatchabot reach on`), described in [docs/public-access.md](public-access.md):

- Funnel is pointed at a separate, loopback-only **public listener**
  (`127.0.0.1:8092`), on Funnel's port 8443. Everything arriving there is
  treated as a stranger, whatever its headers say.
- `tailscale serve` on 443 stays what it is: your private tailnet address,
  on the normal port. Turning public access on or off does not touch it.
- It can only be turned on in `accounts` or `identity` mode, with a second
  factor for the owner, "only invited people" on, and automatic upgrades on
  the stable channel; in **password mode it is refused**.
- The public address is `https://<your-machine>.<your-tailnet>.ts.net:8443`.
  `HATCHABOT_PUBLIC_URL` stays the private address. While public access is
  on, invitation and password-reset links are made for the public address
  (the person opening one may not be on your tailnet); with it off, for the
  private one, as before.

What Funnel needs from your tailnet (Hatchabot reports which is missing, with
the link): MagicDNS, HTTPS certificates (admin console → DNS), and the
`funnel` node attribute for this machine (admin console → Access controls).
On a Mac, Funnel needs the open-source Tailscale, not the App Store app.

## The OpenClaw console needs HTTPS

Each agent's OpenClaw console (click the agent's icon) creates a device
identity with WebCrypto, which browsers only allow in a *secure context*: an
`https://` page, or `http://localhost`. Tailscale encrypting the wire doesn't
count — the browser judges by the URL scheme alone.

So from another machine, open Hatchabot at its **https** address
(`https://<machine>.<tailnet>.ts.net`, set up with `tailscale serve` above), not
`http://<machine>:8080`. Over plain http the app says so instead of opening a
console that can never connect. It works on the host itself because
`localhost` counts as secure even without TLS — which is why it can look like
"only works on localhost".

The console opens inside Hatchabot rather than in a new tab (an *Open in new
tab* link is there if you want one). It is served through Hatchabot on its own
origin — that is what lets it work off-machine while the agent's gateway port
stays bound to loopback — so it is an owner tool: whoever opens it has a shell
in the agent's container.

### "Device pairing required"

On HTTPS, the next thing OpenClaw asks is that each **new browser** be approved
once. Its own message says to run `openclaw devices approve <id>` "on the
Gateway host" — but the gateway runs inside the agent's container, so that is
not something you can do from a laptop.

Hatchabot does it for you, automatically: while the console panel is open it
watches for the request and approves it, then reconnects — you don't click
anything. It approves only requests made in the last ten minutes (the one you
just caused), only for the agent's owner, and only while that panel is open. If
it can't, an **Approve this browser** button appears instead. This is safe because the only way to
reach the gateway from another machine is through Hatchabot's proxy, which
already requires your session — the gateway itself listens on loopback, and
loopback clients never need pairing.

Approval is stored on the agent's volume, so that browser stays approved
through rebuilds. By hand, if you ever need it:
`docker exec <agent-container> openclaw devices approve <request-id>`.
