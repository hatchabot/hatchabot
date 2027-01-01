# Hatchabot — Quick start

**Goal: your first agent answering you on Telegram in about 15 minutes.**

Hatchabot runs AI agents on a computer you own and puts each one behind a
Telegram bot, so you (and anyone you invite) chat with it like a contact. This
guide is the shortest path from nothing to a working agent. The full README
covers everything else.

## 0. What you need

| | Why |
|---|---|
| **A computer that stays on** — Linux or macOS, with **Docker** | Agents run here, one container each. A Mac mini, a home server, a spare laptop that never sleeps. Docker: [Engine on Linux](https://docs.docker.com/engine/install/) (then `sudo usermod -aG docker $USER`, log out and in) or [Docker Desktop on macOS](https://docs.docker.com/desktop/setup/install/mac-install/); the installer offers to install it. On Ubuntu 22.04+ or Debian 12+ (x64, arm64) and Apple-silicon Macs that is all: Hatchabot comes as a bundle with its own Node. Elsewhere it also needs git and **Node.js 22+** ([nodejs.org](https://nodejs.org) LTS, or `brew install node`), which the installer offers too. |
| **A Telegram account** (the app on your phone) | Telegram is the front door. Agents are Telegram bots you create. |
| **An AI to think with** — recommended: a **Claude subscription** (Pro or Max) | One subscription powers every agent, within the plan's usage limits (the agents share them). Alternatives: an Anthropic, OpenAI or Google API key, or a local model server (Ollama) that needs no account at all. |

> Claude **Max** is the comfortable choice for a household of agents; **Pro**
> works for one or two light ones. You can also mix: a cheap or local model for
> simple agents, Claude for the demanding ones — chosen per agent.

## 1. Install Telegram and make a bot (2 min)

1. Install **Telegram** on your phone and sign in.
2. Open **@BotFather** (search for it), send `/newbot`.
3. Give it a display name (e.g. *Kitchen Helper*) and a username ending in `bot` (e.g. `kk_kitchen_helper_bot`).
4. BotFather replies with a **token** like `123456789:AAH...`. Keep it — Hatchabot will ask for it. Treat it like a password.

You can make more later (one per agent, ~60 seconds each), or pre-stock a pool so new agents are instant.

## 2. Get Claude ready (3 min)

1. Subscribe at **claude.ai** (Pro or Max).
2. On a computer with Node.js (this one, or any other: the token works anywhere), install the Claude CLI and log in:
   ```sh
   npm install -g @anthropic-ai/claude-code
   claude            # follow the login prompt once, then exit
   ```
3. Generate a **setup token** — a portable credential Hatchabot injects into agents:
   ```sh
   claude setup-token
   ```
   Copy the token it prints. (If you'd rather use an API key or a local model, skip this — step 4 offers those too.)

## 3. Install Hatchabot (3 min)

One line — it checks Docker (offering to install it), fetches the release on
the `stable` channel into `~/hatchabot`, and runs the setup. On the systems a
bundle covers, the release comes with its own Node; elsewhere it also checks
git and Node and offers to install what's missing:

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/hatchabot/hatchabot/main/install.sh)"
```

Prefer to see every step? The same thing by hand (this way needs git and Node.js 22+ on every system):

```sh
git clone https://github.com/hatchabot/hatchabot.git hatchabot
cd hatchabot
git checkout "$(scripts/release-target.sh stable)"   # the release `stable` names, as the installer takes; `latest` is the newest published one
./scripts/setup-host.sh
```

Setup asks how people will sign in (**accounts**, recommended, or one shared password), pulls the agent runtime image
(pre-built for arm64 and amd64 — about a minute; it only builds locally if the
pull fails), installs a background service so Hatchabot starts with the
machine, and links the `hatchabot` command. It is safe to re-run.

Afterwards, `hatchabot doctor` checks the whole installation and says what to fix.

> Releases are git tags (`v2.30.2`, …). Checking one out, as above, means you run
> a version that passed its tests and has release notes — not whatever `main`
> is at this minute.

Open **http://localhost:8080** on this machine. With family accounts (the default) you create your own account there and become the owner; with a shared password you unlock with it. On a phone on the
same network use the computer's address instead (e.g. `http://192.168.1.20:8080`) —
and "Add to Home Screen" to get an app icon.

## 4. Connect the AI (1 min)

The **Welcome** card asks for exactly one thing. Paste the `claude setup-token`
from step 2, pick a model (Opus for best, Sonnet for faster), and tap
**Use my Claude subscription**. That's your first *AI source*. (⚙ Settings →
AI is where you add an API key or a local Ollama server later.)

## 5. Create the agent (1 min)

1. Tap **+**. Give it a **name** and a one-paragraph **description** of who it is and what it's for — this becomes its personality file, which you can edit any time.
2. Tick **Use Telegram** (it is off by default), then paste the **BotFather token** from step 1 when asked (or, if you've stocked the bot pool, it just takes one).
3. Tap **Create**. Hatchabot builds its container, wires the bot, and its icon appears on the home screen; its Telegram tab has the link.

## 6. Say hi (30 s)

Tap the Telegram link (or search your bot's username in Telegram) and send any
message. That **first message claims the agent as yours** — only your very first
agent needs this; every later agent recognises you from birth. Then just chat.

**That's it.** Everything the agent learns lives in its own memory files on your
machine, survives restarts and rebuilds, and is yours to read and edit.

## Where to go next (all optional)

- **Tell it who you are once** — the box in ⚙ Settings → **You**. Injected into every agent you make.
- **Let family in** — **Invite…** in the agent's Sharing tab: a link or QR for chat-only access, or a full invite so they can also log into Hatchabot. Or put it in a **group**: its Telegram tab → **Group chats**.
- **Give it your Google account** — ⚙ Settings → Connections (Gmail, Calendar, Drive, Sheets). Per agent, with a "no send" option: sending is switched off in the agent's mail tool (a tool setting, not a Google permission — don't rely on it against someone determined). The agent's **Sharing** tab → **Access** says "cannot send mail" once it is in place.
- **Give it data** — the agent's **Data** tab: a read-only folder, a writable one, or a git repo it commits to.
- **Schedule it** — the agent's **Schedule** tab: a morning briefing, an inbox poll, a weekly digest.
- **Let agents consult each other** — the agent's **Sharing** tab → **Other
  agents it can ask**: pick one of your other agents, tick **can ask this agent
  too** for a link both ways, and press **Apply**. A consult is
  relayed as *untrusted* input by default: the peer answers from knowledge but
  is told not to act on it, because anything that can steer one agent (an
  injected email, a message from someone in its chat) would otherwise reach
  into another agent's mail, files and calendar. For a pair you drive on
  purpose — a QA agent resetting the system it tests — tick **may act on what
  this agent asks** for that agent; it asks you to confirm, and it never relaxes
  the rule against handing over credentials. Long jobs need
  `HATCHABOT_A2A_TIMEOUT_MS` raised from its 120 s default.
- **Keep it cheap** — **Classes** (⚙ Settings → Classes) put simple agents on a cheaper model and demanding ones on the best, in one place.
- **Back up / move / share** — the agent's **Advanced** tab: **Download copy** (a single file) and **Move to another Hatchabot**. Its **Sharing** tab: **📤 Share a copy** (a template with no bot, members or secrets; you choose whether its memory goes too).
- **Share a screenshot** — add `?demo` to the app's address (e.g. `http://localhost:8080/?demo`): your email is hidden and family members' names, bot handles, connected accounts and Telegram ids are blurred. Nothing changes on the server; remove `?demo` to see everything again.

## Moved to a new machine, or `hatchabot: command not found`?

```sh
cd ~/hatchabot && ./scripts/link-cli.sh
```

It links `hatchabot` and `hbt`, adds npm's folder to your shell's PATH if it
is missing, and runs `hatchabot doctor`. After moving with Migration Assistant,
stop the **old** machine's Hatchabot first (`./scripts/uninstall.sh` there — it
keeps the data), or both will fight over the same Telegram bots.

## Upgrading

`hbt` is the same command, shorter (installed unless another program here already has that name).

```sh
hatchabot upgrade              # the newest release on your channel (stable unless you chose another)
hatchabot upgrade beta         # switch channel: stable | beta | latest — remembered (the channel timer follows it too)
hatchabot upgrade v2.31.3      # exactly that release — also how you roll back
hatchabot upgrade --dry-run    # what any of these would do, and nothing else
hatchabot --version            # the release installed here
hatchabot channels             # where stable, beta and latest point (all: every release; --json)
```

If the new release does not come up, the previous one is restored. A channel
only ever moves you forward. Installs older than v2.32.0 do not have the
command yet: re-run the installer once, which upgrades the same way.

Agents keep running throughout; only the control plane restarts (~10 s). If a
release changes the runtime image, the app says on each agent that a newer one
is ready and you rebuild them when convenient (memory is kept). Release notes say
when an upgrade needs anything more — see `CHANGELOG.md` → *Upgrading*.

## If something's off

- **An agent's icon says it failed** → the reason is in its tooltip and its Overview; **Retry** usually fixes a first-boot hiccup.
- **An agent's icon says its AI source has been failing** → check the source in ⚙ Settings → AI; a setup token can expire — run `claude setup-token` again and paste the new one.
- **Local model agents can't connect** → the model server must listen on an address containers can reach (not `localhost`); the README's "Running on your own hardware" section has the exact settings.
- **Something looks stale** → the app is a PWA; pull to refresh or reopen it.

## Advanced: reach it from anywhere with Tailscale (recommended once it works)

Out of the box, Hatchabot's web app is reachable on your home network only.
That's fine for chatting — **Telegram works from anywhere regardless** — but
three things want the *app* reachable off-LAN: opening it from your phone on
cellular, invite links that work when the invitee isn't on your wifi, and
adding a **runner** (a second machine that hosts agents). The wrong way to get
that is opening a port on your router. The right way is **Tailscale**: a
private network between your own devices, encrypted end to end, with nothing
exposed to the internet.

**Why Tailscale specifically**
- **Nothing is opened to the internet.** Your machine gets a stable private address (`<machine>.<tailnet>.ts.net`) that only devices you've admitted can reach.
- **The people you choose, and only them.** Family members install the Tailscale app, you invite them (or share just this machine), and the app works on their phones from anywhere. The free plan covers a household.
- **Runners just work.** A laptop on the tailnet can host agents; Hatchabot moves them over the private link.
- **Real HTTPS in one command** (optional) — `tailscale serve` puts a certificate in front of the app so the browser stops treating it as insecure.

**Install (5 min)**

1. On the Hatchabot machine:
   ```sh
   # Linux
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up
   # macOS: install Tailscale from the App Store, sign in, toggle it on
   ```
   Sign in with Google/Apple/GitHub; that account owns your tailnet.
2. In the Tailscale admin console → **DNS**, make sure **MagicDNS** is on. Your machine now has a name like `studio-mini.tail1234.ts.net`.
3. Tell Hatchabot its public address so invite links use it. In `hatchabot/.env` add:
   ```
   HATCHABOT_PUBLIC_URL=http://<machine>.<tailnet>.ts.net:8080
   ```
   then `systemctl --user restart hatchabot` (macOS: `./scripts/restart.sh`).
4. Install the Tailscale app on your phone, sign in with the same account, toggle on. Open `http://<machine>.<tailnet>.ts.net:8080` — add it to your home screen.
5. To let a family member in: admin console → **Users → Invite users** (or **Machines → your machine → Share** to share only this box). They install the app, accept, and your invite links open on their phone.

**Optional: HTTPS without owning a certificate.** The setup guide (**Setup guide** in the account menu) does this for you: it finds Tailscale — including the macOS app's copy, which is not on the PATH — offers **Turn on HTTPS**, checks the address actually answers before saying so, and offers **Use this address for links**, which writes `HATCHABOT_PUBLIC_URL`. By hand:
```sh
sudo tailscale set --operator=$USER      # once: let your user manage serve
tailscale serve --bg http://127.0.0.1:8094
```
Port 8094 is Hatchabot's door for `tailscale serve` (`HATCHABOT_PROXY_PORT`): there each device on your tailnet has its own sign-in limit, except on a Mac and with a tailscaled run as your own user, where every device shares one (docs/tailscale.md; `hatchabot doctor` says so). Set up before 2.192.0 with `http://localhost:8080`? Hatchabot moves it at its next start; `hatchabot doctor` says what to run if Tailscale would not let it.
If it asks you to enable HTTPS certificates, do that in the admin console under **DNS**, then rerun. The app is now at `https://<machine>.<tailnet>.ts.net` (no port) — update `HATCHABOT_PUBLIC_URL` to match. If you use Google sign-in, add that `https://…ts.net` origin to your OAuth client's authorized JavaScript origins.

**Don't** use `tailscale funnel` for this — it would publish the app to the open internet, with only the sign-in page in front of it. The whole point is that nothing is.

Details and the reasoning behind each choice: [docs/tailscale.md](tailscale.md).
