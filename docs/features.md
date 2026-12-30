# Hatchabot features — a tour

What exists today, in one place. Each section says how to do the thing; where a
deeper doc exists, it's linked instead of duplicated. Updated 2026-10-07.
What changed lately, in plain words: [whats-new.md](whats-new.md).

**Start here: you don't have to do any of it yourself.** Hatchabot ships with a
manager — *your Hatchabot agent* — that you talk to in plain words: "which
agents look unhealthy?", "make a travel agent for the Sicily trip", "put an
agent back on the fleet image". It reads everything and changes nothing:
anything that would alter your fleet comes back as a card you confirm. Nobody
else's agent platform hands you an agent whose job is running the platform.
See [Your Hatchabot agent](#your-hatchabot-agent-the-manager).

**It is also the fleet's supervisor.** Your Hatchabot agent keeps each agent on
the least capable model that does its job well, in both directions, from a
scorecard of evidence it reviews every week; every model change is recorded,
a quality guard proposes switching back if errors rise after a switch, and the
realised saving is shown as one line ("Saved by cheaper models: ≈ $12.40 this month"). Each
agent's tile carries its cost for the last week ("$4/wk"), with a Cost view and
the model price list in the app. You confirm every change. Dollar figures are
estimates from measured tokens at Anthropic's list API prices. It also watches
how agents use tokens: Hatchabot flags an agent stuck in a loop under Alerts
and says so once on Telegram; a conversation grown large gets a compaction or
a per-agent conversation cap proposed as a card; and the "Weekly token review"
checks the prompt cache and what scheduled tasks cost. An agent, or the whole
machine, can have a monthly budget: you hear at 80% and 100%, and an agent can
be paused at its limit until the 1st. All of that advice comes together in one
ranked list, **Recommended**, at the top of Usage. See [Recommended](#recommended-one-list-of-cost-advice),
[Right-size](#right-size-the-model-steward),
[Token steward](#token-steward), [Cost badges](#cost-badges),
[Model prices](#model-prices) and [Budgets](#budgets).

## What Hatchabot is

Hatchabot turns a machine you own into a home for AI agents. Each agent is an
OpenClaw runtime in its own Docker container with its own durable volume
(memory, config, sessions), fronted by a Telegram, Slack or Discord bot — or
by nothing at all, in which case you talk to it in the app. Agents are
ephemeral problem-solvers you create, use, and delete, while the Telegram
bots that front them outlive any one agent and can be recycled into the next.

You run the fleet three ways, and the first is the one that makes Hatchabot
different: **ask your Hatchabot agent**, a manager that lives in the fleet it
manages; the **web app** (installable as a phone PWA); or the **`hatchabot`
CLI**.

## Installing and upgrading

One line installs it: `curl -fsSL https://hatchabot.com/install.sh | bash`.
Since v2.132.0, on Ubuntu 22.04+ and Debian 12+ (x64, arm64) and on
Apple-silicon Macs, Docker is the only prerequisite: the installer downloads
the release's prebuilt bundle (Hatchabot with its own Node and database
driver), checks its hash and runs its self-check, so the machine needs no
git, Node or compiler. Anywhere else it falls back to the native install. It
adds you to the docker group without a log-out (on a Mac without Docker it
offers Docker Desktop through Homebrew), and it ends with the link to open
and a QR code for your phone, the first-run code carried after a `#` so it
never reaches a server. `hatchabot upgrade` and the channel timer swap in the
next release's bundle the same way, leave `.env` and `data/` alone, and roll
back if the new release does not start. Details:
[install-bundle.md](install-bundle.md).

## The home screen

The app opens on the icon home screen, the only one since v2.155.0 (the
older card view, the "classic look", is gone). A browser that had chosen the
classic look is shown, once, a short map of where the card's buttons went —
everything is in the agent's page now (click its icon; the sheet's tabs are
below) — and `?ui=classic` or `?ui=v2` left in a bookmark is ignored.

The header holds:
- **Consoles** (a speech bubble, first; v2.139.0): back to the agent you were
  talking to, with its tabs. The first time, it opens your Hatchabot agent
  with the switcher. **⌘K / Ctrl+K** on the home screen does the same. See
  [Consoles](#consoles-tabs-a-switcher-and-an-address-per-agent).
- **New agent**, whose panel also offers *start from a template* and *open a
  .hatchabot file*.
- **Usage** (a bar chart) and **Resources** (a chip), each opening its own
  panel. They replaced **Status** on 2026-10-05 (v2.123.0, Chris): its Tools
  tab repeated Bulk actions (Rebuild all moved into Bulk actions, memory
  search for every agent into Settings → Hosts), its Health tab repeated the
  home screen (what it alone showed — each machine, the latest backup, the
  OpenClaw version — is the machine line at the foot of the home screen, its
  problems Alerts on the Hatchabot agent's tile, or on the machine line when
  there is no Hatchabot agent), and Activity is the home
  screen's last section.
- **Bulk actions** (a bolt), shown once there are two agents to pick from;
  **Rebuild all** and **Check all** are at its foot.
- The buttons are symbols only — speech bubble, chart, chip, bolt, gear, plus — with the name on
  hover (Chris, 2026-09-27). On a phone they tighten, and under 400 px wide the
  wordmark gives way to the logo.
- **Settings**: this machine's settings, opened directly.
- An inbox button, which appears only when someone has sent you an agent, with how
  many are waiting. The inbox lists the newest 50, and **Show more** the next 50.
- The account menu: who you're signed in as, light or dark appearance,
  install as an app, help, report a problem, the version, and sign out.

- **No hub.** The Hatchabot agent is the first tile of the **Default** group,
  fixed in place (it cannot be dragged), and **Usage**, **Resources**, **Bulk
  actions**, **Settings** and **New** are buttons in the header beside your
  account. The numbers the old dashboard showed live under Usage and
  Resources, the machine line at the foot of the home screen, and Settings →
  Messaging → Telegram (Chris, 2026-09-26; Status retired 2026-10-05).
- **The foot of the home screen**: **Activity** — the newest dozen events
  (rebuilds, members let in, snapshots, failures in red), read with the list
  at most every 30 seconds, foldable; **See all** opens the full log (filter by
  agent, each event's detail). A long change — a move, an import, a restore,
  an archive, an app install — is **one line** ("Moved to Laptop runner ·
  3 min", red if it failed or was undone, amber while it waits for your
  choice) that opens to its steps (a button: Enter or Space opens it too);
  its steps are not lines of their own (they stay in the agent's Setup log).
  Under it, for the machine's owner, **the machine
  line**: each machine and its agents (a runner says whether it answers),
  the latest backup (late, incomplete or keyless in amber), the OpenClaw
  version. A runner that is not answering, a machine whose Docker is not
  running and backups that are late are also **Alerts** on the Hatchabot
  agent's tile. What needs you shows at the top
  (**Alerts**) and under View by → **Alerts**. Until you have a
  manager, a box at the top of the home screen offers to set one up.
- **The setup guide doesn't disappear.** Until the first agent exists it shows
  itself — connect the AI, make a Telegram bot, create the agent. After that it
  keeps going with the four steps that decide whether the house is actually set
  up: **set up the Hatchabot agent**, **connect it to a chat app**, put Hatchabot
  on an **HTTPS address** your phone can reach — on a machine already on a
  tailnet it names that address and shows a QR for the phone, rather than
  handing out a command — and **check a backup has run**. Every
  step is ticked from live state, never from "you have seen this", so it is
  still honest a month later. While something is left it is one folded line
  above the agents, **⚑ Setup — N of M done · K left**; after that, **Setup
  guide** in the account menu still opens it.
- **Alerts** collects what needs you: changes your manager prepared
  (Confirm / Cancel; its cost and model changes are items under Usage →
  Recommended since v2.158.0), the ones that were confirmed and then *failed*, with the
  reason (one that a restart of Hatchabot cut off says *Interrupted*: check
  whether it happened, and if not press **File it again**, which files the
  same change as a new card for you to confirm, here or, for a cost or model
  change, under Usage → Recommended, saying that what it says is as of when
  it was first filed; nothing is tried again by
  itself, and your manager is told of it when Hatchabot starts), and **people knocking** — an *expected* join request (strangers
  never get this far; see *Members & invites*) with **Let them in**,
  **That's me** and **Not now**, which is where someone is admitted now that
  the Telegram management bot is retired.
- **My order: arrange them yourself.** Beside **Age · Name · Activity** above
  the agents is a fourth choice, **My order**: the order you put them in.
  With it chosen, drag an icon to where you want it inside its group (a thin
  line shows where it will land), or drop it between two icons of another
  group to move it there. Without a mouse, open the agent: its **Overview**
  has an **Order** row — "2 of 5 in Family" — with **Move earlier** and **Move
  later** (hold Shift to go all the way to the start or the end). Using them
  while another sort is chosen switches the home screen to My order, so you
  see the move. Under Age, Name or Activity the icons stay in that sort, and
  dragging one inside its own group changes nothing (the page says to choose
  My order). In My order each group's header also has **A→Z**: it puts that
  group in alphabetical order once and keeps it — press it again for Z→A —
  and dragging or Move earlier / later still rearrange it afterwards. My
  order is the order the classic look kept (removed in v2.155.0), so nothing
  arranged there was lost.
- **Agents are icons** in their groups. Drag one onto another group to move
  it, onto **Archived** to archive it, or onto one of the two
  strips that appear at the bottom while you drag: **start a new group**, or
  the **bin**. Dropping on the bin does not delete anything — it opens the
  confirmation that makes you type the agent's name, because a drag is a fast,
  imprecise gesture and deleting is the one thing that cannot be undone. On a phone, press and hold,
  then drag; an ordinary swipe still scrolls. Every drop has a keyboard way
  too: the agent's Overview has **Group** (including ＋ New group…) and, at its
  foot, **📥 Archive** and **Delete…**.
- **An icon's menu.** Right-click one of your agents' icons (or press the
  keyboard's menu key, or Shift+F10, on it) for **Open**, **Settings**,
  **Stop** or **Start** (**Wake**, **Retry**, **Restore…** where those
  apply), **Rebuild**, **Archive…** and **Delete…**, without opening the
  agent. On a phone, press and hold an icon and let go without moving it;
  hold and move still drags it. Each entry does what the agent's own button
  does and asks what it asks: a rebuild of a running agent, Archive and
  Delete still confirm. The management agent's icon has no menu.
- **Planned: agents you mean to make.** In the Groups view, a **Planned**
  group sits below your groups (before *Shared with me* and *Archived*). Type
  a name in **Plan an agent…** and press Enter or **Add**: it appears as a
  ghost tile — a dashed outline with a ＋, no colour — so it reads as not
  made yet. Click a ghost tile to make it: **New agent** opens with the name
  filled in, and once an agent with that name exists the plan leaves the
  group by itself. The small **×** on a ghost tile removes the plan (it asks
  first); it is a real button, so Tab reaches it. While the group is empty
  it stays folded to one header line; **Show** opens it. Plans are per
  account and are kept on the machine, so every browser you sign in with
  sees the same list.
- **Check all: a health check on every agent.** **Check all** at the foot
  of **Bulk actions**, or **❤️ Check all agents** on the machine line, asks
  each of your running agents in turn whether it answers and checks its
  settings for mistakes — the same check as **Check health** on one agent's
  Overview, a few seconds each. A line above the agents shows how far it has
  got (with **Stop**), then what it found: how many were checked, which ones
  are worth a look (each name opens that agent), and how many were not
  running, or out of reach, and so not checked. An agent with a problem shows **Worth a look**
  on its icon, the finding in its tooltip ("Health check: it didn't answer",
  "1 setting to fix: …"), and sits under View by → **Alerts** — **Show under
  Alerts** goes there. The results last until you check again, press ✕ on
  that line, or reload the page; clearing an agent from Alerts does not hide
  a fresh finding.
- **A blue dot at the top left** means the agent has said something in its
  console since you last had that console open — a reply that finished after
  you closed it, or a scheduled task's result on an agent with no chat app.
  Opening the console clears it. Messages that went to Telegram, Slack or
  Discord are not flagged; those apps show their own unread marks.
  To hear of a task's result away from the app, tick **📱 Tell me on
  Telegram when it runs** on the task (the agent's Schedule tab): each time
  it has run, your Hatchabot agent's bot sends you the task's name and a link
  that opens the agent — the result itself stays in Hatchabot.
- **A small mark on the icon** shows which chat apps reach the agent: a
  blue paper plane for Telegram, a purple hash for Slack, a blurple pad for
  Discord. An agent on two apps wears both marks, overlapped, rather than one
  mark and a **+1** that never said which app it stood for.
- **An idle badge** on a quiet agent says how long it has been quiet — `2h`,
  `1d`, `1w` — so a fleet of icons tells you at a glance which ones have
  stopped being used.
- **Status lives on the icon**, in the settings sheet too: its bar carries the
  agent's icon, its name and one coloured pill — *Ready*, *Worth a look*,
  *Waiting for a bot* — with Start, Retry or Restore right there, instead of
  repeating all of it as a row inside Overview. On the home screen: a dashed
  spinning ring while it rebuilds, red
  with **!** when it failed or its AI source is rate-limited, a dotted blue
  ring when it is waiting on you (a bot token, someone asking to join),
  greyed out when stopped. Hover for the reason.
- **Click an icon to talk to it.** It opens OpenClaw's console in the page
  (over HTTPS, see `docs/tailscale.md`). The **⚙ Settings** button in its bar
  opens the agent's settings. An agent that needs you opens straight to
  settings instead.
- **Settings are one sheet with tabs**: Overview, Personality, AI, Data, Files,
  Telegram, Discord, Slack, Sharing, Schedule, Usage, Advanced. **Overview** sets
  its group and class; **Telegram**, **Discord** and **Slack** each hold that
  app's bot (connect, remove, rooms, re-check); **Sharing** holds members,
  invites and peers; **Data** is delineated into Folders, Git repos,
  Connections and History. The editors live right in those tabs, not
  one panel deeper. Every button from the old classic card is in one of
  them.
  A template agent whose Setup values were never filled in says so at the
  top of Overview, with **Fill its Setup values** to go straight to them; the
  Telegram tab has **Telegram Web** beside **Open in Telegram**, for a
  computer without the Telegram app. Each select on the sheet is named by a
  real label, and the agent's icon in the sheet's bar is a button (Enter or
  Space changes it).
- **Every panel slides in from the right** with **‹ Back** at the top. Panels
  stack: Back returns to whatever opened it.
- **Machine settings have nine tabs**: You (your account, other accounts,
  "about you", reaching this Hatchabot from anywhere), AI (sources, model
  prices, budgets, plus the voice-notes and web-search keys), Classes (agent
  classes), Messaging (the Telegram bot pool, parked Discord bots and Slack
  apps), Connections (Google accounts), Hosts (this machine's defaults, runners,
  automatic rebuilds), Backups, Security (access tokens, who and what each agent
  can reach) and Advanced (other Hatchabot servers; the runtime images — try a
  candidate on one agent, promote, delete; building one is the Hatchabot
  agent's job, not a form here — and derived images).
  Every section on every tab is drawn inside its own outlined card.
- **Check an agent's health on its Overview**: the result appears right
  there, not in another panel. After setup, Rebuild or wake, and during the
  daily fleet check, Hatchabot compares the running agent with its settings.
  An alert like **Brave search isn't loaded** names the difference and offers
  **Rebuild** on Overview. The Setup log records when it appeared and cleared.
  **Check all** checks again. If the gateway cannot confirm a repair, the
  last finding stays visible. Search installation and activation have separate alerts.
  OpenClaw 2026.9.8 can confirm installation while activation is unknown.
  Replacing a chat account retires its old finding.
  Sleeping agents wait until they wake. The check
  sends no messages or search queries and uses no model turns.
- **Set up browser voice under Advanced → Voice** (agent owners): check the
  running agent's Talk configuration, press Set up Talk to link it to this
  agent and reuse its existing voice credentials, then try its
  existing console conversation. A configured result is not a tested call;
  start the microphone explicitly in the console. Browser voice needs HTTPS
  or localhost and microphone support. Telegram voice-note transcription has
  a separate shared key whose changes apply on Rebuild. See [Voice](voice.md).
- Long introductions show two lines; **More** reveals the rest.
- **Hatchabot itself is the first tile**: your manager, fixed first in
  Default, with a small gold star on its left edge and a stronger gold
  outline (see [The manager's tile](#the-managers-tile)). Click it to talk;
  ask it to create, fix, move or share agents.
  Every change arrives as a card showing exactly what it will do, and nothing
  happens until you press its Confirm.
- **Icons are picked for you.** The first time the new screen sees agents
  without one, your management AI chooses an emoji and colour for each from
  its name and description (or, with no AI set up, a keyword table does).
  Change any of them with **Change icon** on its Overview: pick an emoji,
  paste any one, or press **✨ Ideas from Hatchabot** for a row of the AI's
  suggestions, each on a colour (press again for different ones). Type what
  it should show in **What should it show?** ("a birthday cake") and the
  ideas follow that instead of the name. Nothing
  changes until you press Save. Icons travel with
  the agent: backups, shared copies and agents sent to someone else keep
  theirs.

### View by

**All agents** puts every non-archived agent together, including shared agents
and child agents, in A–Z order by default. Its sort is remembered separately
from Groups, and the manager follows the same alphabetical order. Your saved
groups stay intact; switch back to **Groups** to arrange them. Archived agents
remain in their own section.

The bar above the agents: *Groups* is the arrangement
you made — drag between groups, and under My order within one. The other views bin the same
agents by **Machine**, **Source** (its AI source), **Model**, **Cost** (a week at API
prices; see [Cost badges](#cost-badges)), **Image** (the fleet default, a
pinned base image, or each derived image by name), **Pinned** (which image
an agent is pinned to, or that it follows the fleet default), **Class**, **Status**,
**Activity** (when each agent last did something or had something done to it:
a message, a rebuild, a sleep, a wake, a change to its settings, or its
creation: the last hour, today, this week, this month, longer ago) or **Rebuilt** (the same bins, by when
its container was last built),
read-only, remembered per device. **Alerts** bins by what wants you, most
urgent first: Waiting for your choice (a move, import or restore a restart
cut off, held until you choose — it cannot be cleared), Failed or changed by
hand (or not answering), Knocking, To read, To rebuild, Alerts, Fine. An agent you have taken
out of the way with 🔕 (on the section's header for everyone in it, or on the
agent's own sheet under its notices) moves to Fine. Clearing
remembers what was flagged, so the agent comes back the moment something
new happens to it — a new restart, a new reason to rebuild, a failure —
and **Show again** on its sheet brings it back by hand. Knocking and To
read are not cleared this way: they go away by answering. The bar appears
once there is more than one agent; the read-only views list their bins
alphabetically (the two time views newest first), with *Shared with me* and
*Archived* last. On the same
bar in every view, **Age** (newest agent first), **Name** (A→Z),
**Activity** (most recently active first) or **My order** (the order you
arranged; see *My order* above) orders the agents within each bin;
press the active one again to flip it (My order has no direction). Dragging an agent's icon still moves
it to another group (or to Archived); positions inside a group follow the
sort, and only My order lets a drag place it. The Cost view has its own **Cost** sort as well (most expensive first).
The views are tabs for the keyboard too: Tab reaches the chosen one, and the
left and right arrow keys (Home and End) move between them; the agent
sheet's tabs work the same way, and the account menu's items follow the up
and down arrow keys.

### The Activity view: recent activity, unread replies, and each agent's last line

In View by → **Activity**, **Active in the last hour** comes first, followed
by **Unread**, then the older activity groups. Agents with replies you have
not read (the blue dot) appear in Unread, newest reply first, and are not
repeated in the time bins. Empty sections are omitted. Hovering a tile shows its last line in the
tooltip, with how long ago: who spoke last and how it began ("You: thanks",
"Robin: can we do tacos?", the agent's own words with no name), **⏰ Daily
brief ran** when the last thing was a scheduled task, or **needs you: …** in
Alerts's own words. The same line is in the tooltip in every view (read
with the list, at most every 30 seconds). Nothing is added under the tiles,
and a click on a tile does what it always does.

**The tile's tooltip** has three parts. First, what the agent is doing: its
name and status, up to three alerts ("+2 more on its page" past that), and
its last line, cut to two lines. Then what it costs: the cost line, its
monthly budget, and its spending alarm (both shown even in a window with no
use). Last, its runtime: its model and how long its OpenClaw process has been
up ("claude-sonnet-5 · up 3 h 12 min"), the OpenClaw version and whether an
update is ready, how often it restarted by itself since its last rebuild with
how the last run ended ("last: a memory fault", exit 135; "killed, usually for
memory" is 137), and its Telegram bot. The agent list carries `startedAt`,
`restarts` and `lastExitCode` for this (read with the list, from Docker). The
tooltip opens below the icon, or above it when there is no room below, never
over it, and pressing an icon hides it, so the groups stay in sight while you
drag the icon to one.

- *Who sees which line*: what that person could already read in the agent's
  console. The owner's console reads every conversation, so the owner sees
  the newest of them (a member's Telegram line carries the member's name, a
  web-chat guest's line the guest's). A web-chat guest sees only their own
  conversation. A member who cannot chat with the agent here sees no line.
  A line nobody can place is not shown.
- *Cost*: none on a quiet agent. The line rides on the session read the
  home screen's poll already does once a minute; only a conversation that
  moved gets one more read of its last few messages, inside the agent's
  container. The cleaned line (at most 120 characters) is kept, so an agent
  that is asleep or stopped shows its last line without being woken or read.
  The app asks for the lines (`GET /v1/recent?all=1`) only while the
  Activity view is shown; if that fails, the view is drawn without them.
  Message text is never written to the logs.

### Find a conversation: which agent was it?

**🔎 Find**, at the end of the View by row, looks for words in what was said
to every agent, for when you remember the subject but not the agent. The
switcher (⌘K) has it too, under its list: it takes the name you typed along.

- *What it finds*: messages you or the agent wrote that hold **all** the words
  you typed. Capitals and accents do not matter, a word matches the start of a
  longer one ("mortgage" finds "mortgages"), and "quotes" keep a phrase
  together. It matches words, not meanings: for "real estate", try "house" or
  "mortgage" too, or ask your Hatchabot agent, which tries several.
- *Where*: every conversation the agent still has, on Telegram, the other chat
  apps and the web, those before a `/reset` included. Agents that are asleep, stopped or
  archived are read from their stored data, and none is woken. Scheduled
  runs, what an agent looked up with its tools and its sub-agents' work are
  left out; a result a scheduled task posted into a chat is a message there.
- *What it shows*: the likeliest agents first, each with its newest matching
  lines, the matches marked, who said it and when. A click opens the agent.
  Passwords and keys in a line are masked. An agent that could not be read is
  named, with why (its machine is off, or it is being rebuilt).
- *Who sees what*: the owner's search reads all of an agent's conversations,
  as its console does. A web-chat guest's reads only their own, and a member
  who cannot chat with the agent here gets nothing from it.
- *Cost*: no AI is asked and nothing is kept: each search reads the
  conversations again, a few agents at a time, for up to 45 seconds. The words
  are never written to the logs.

### Consoles: tabs, a switcher and an address per agent

Clicking an agent opens its OpenClaw console over the home screen — at once,
with a spinner ("Opening the console…") until the console has loaded; the
server reads behind it took seconds on a cold start and used to show nothing
meanwhile (v2.165.0). Since
v2.138.0 each agent you open gets a **tab** in the console's top bar: gold on
the active one, a dot when an agent in another tab has a new reply. Switching
is instant and keeps your place, because each open console stays loaded
behind the others, up to five (the one used longest ago unloads, and loads
again when you pick it).

- **The tabs in your order**: drag a tab onto another and it lands on the
  side you drop it; with the keyboard on a tab, **Alt+←** and **Alt+→** move
  it one place. The order is kept with the open tabs on this device.
- **The switcher**: **＋** in the tab bar, or **⌘K / Ctrl+K** (also from
  inside a console). Type part of a name, press Enter. On a phone, the
  agent's name in the top bar is the switcher.
- **× closes a tab.** Closing the console window unloads every console, so no
  connection outlives it; the tabs are remembered on that device and load
  when picked.
- **An address per console** (v2.140.0): `…/#console=<agent>` opens
  Hatchabot on that agent's console, signing in first when needed. The
  address bar shows it while the console is open, so a reload comes back to
  it and it can be bookmarked; the browser tab takes the agent's name.
- **Resize it** (v2.190.0): on a computer, drag the console's left or right
  side, its bottom, or a bottom corner. It stays centred and grows about its
  middle, up to the window. The size is remembered in that browser;
  double-click an edge for the usual size. A phone keeps its fitted layout.
- **The top bar's buttons are icons** (v2.190.0): the gear opens the agent's
  settings, and each chat app's mark opens the agent in Telegram, Slack or
  Discord. Hover for the name.
- A web-chat guest's chat stays a single console.

**Math in replies** (v2.188.0): completed assistant replies render inline
equations in `$…$` or `\(…\)` and display equations in `$$…$$` or `\[…\]`.
KaTeX and its fonts are bundled locally. Equations keep their original LaTeX
for the console's Copy action. A response still streaming shows its source
until it finishes; code, links, user messages and ordinary prices retain their
existing display. Invalid or ambiguous formulas remain source text. Reload
existing console tabs after upgrading; agents need no rebuild. Direct OpenClaw
pages and messaging apps use their own renderers.

### Resources

In **Resources** (its own header button; or `hatchabot top [--sort cpu|mem|name]`): live
CPU and memory per agent, per machine, as Docker measures it — one call per
machine, refreshed every few seconds while the view is open; click Agent, CPU
or any other column to sort (again to flip). Beside the memory: the container's **peak**
since it started and how often it **hit its cap** (see "When a container
restarts on its own"). A runner shows "not measurable" until its
provider reports stats. The machine owner also sees the
machine-level containers (the memory search service and its door, the
Hatchabot agent's doorman); everyone else sees their own and shared agents.

### Cost badges

Since 2026-10-04 (v2.119.0), a small, quiet chip on the top edge of a tile's
icon says what the agent's **last 7 days cost at API prices** — "$4/wk",
"$240/wk", "$1.2k/wk" (whole dollars; thousands with one decimal). A week
under **$1** shows nothing (most agents), so the screen stays calm; a week of
**$100 or more** takes the soft gold wash. The chip sits at the middle of the
top edge, the one place no other mark uses (unread top-left, needs-you
top-right, quiet-for and shared bottom-left, chat apps bottom-right), leans a
little left beside a needs-you mark, and the corner marks paint over it if a
wide one ever meets them. It is absolutely placed, so tiles keep their size.
The constants are `V2_COST_BADGE_MIN_USD` and `V2_COST_GOLD_FROM_USD` in
web/app/home.js.

- *The measure*: the tokens each model actually used in the last 7 days
  (rolling) — input, output, cache reads at the model's share, cache writes
  at 1.25× (2× those the transcripts say went to the one-hour cache) —
  priced at the model's list price, as everywhere else in the app
  (Usage, Right-size). A local model is $0 and gets no chip; a model with no
  known price gets no chip, and the tooltip says "no price known".
- *The tooltip*, in every view: "≈ $18/wk at API prices (≈ $77/mo)" (another
  window: "≈ $1.20/3h … at this pace") and, on a Claude plan, "Counts against
  your Claude plan" (a plan is not billed per token, but this is the room it
  takes).
- *View by → Cost*: bands of a week's cost, written like the chips —
  **>$100/wk**, **$50–100/wk**, **$10–50/wk**, **<$10/wk** — then *No price
  known* and *No usage*. Each band's header shows its count and its total
  ("($1,600 total)"); in another window the bands follow it ("<$1.50/day").
  Inside a band the most expensive comes first: the
  Sort control there has a **Cost** choice (first, and the default for this
  view; again for cheapest first) beside Age · Name · Activity, which work as
  everywhere. The Cost view remembers its own sort; the other views keep
  theirs. The band edges are one list, `COST_BANDS` in
  src/orchestrator/usage/agentCosts.ts ([10, 50, 100]); the app names the bands
  from it.
- *The window* (since v2.122.0): a row of pills under View by when Cost is
  chosen — **1 hr · 3 hr · 6 hr · 9 hr · 12 hr · 1 day · 1 wk · 1 mo** — sets
  the window for the sections, their totals, the tooltip and **every icon's
  chip, in every view** ("$0.35/3h", "$12/day", "$150/mo"; cents under a
  dollar). A week is the default; the choice is remembered per browser. Each
  window has its own bands, about the week's $10 / $50 / $100 scaled to it and
  rounded (an hour: $0.05 / $0.25 / $0.50; a day: $1.50 / $7.50 / $15; 30
  days: $40 / $200 / $400), its smallest chip (a week's $1, scaled) and its
  gold from the top band — `COST_PERIODS` in src/orchestrator/usage/agentCosts.ts.
  Windows are exact: an hour bucket the window only partly covers counts for
  that part, so "1 hr" is the last 60 minutes, not the clock hour. The
  sampler reads every 10 minutes, so the short windows trail by up to that.
- *Where it comes from*: `GET /v1/costs?period=1h|3h|6h|9h|12h|1d|1w|1m`
  (or the older `?days=1…30`, banded by a week's rate) →
  `{ days, at, bands, period?, hours?, chipMin?, suffix?, agents: { id: {
  cost, weekly, monthly, tier, priced, plan?, local?, partial?, approx? } } }`, figured from the hour buckets the
  usage sampler already stores (agent_model_profiles): no container is read
  and no agent is woken. An agent last read before the hour buckets (before
  v2.118) is estimated from its 30-day totals and marked `approx`. Each
  answer is cached five minutes per person; the app reads it with the list
  poll at most every five minutes. Scoped like the agent list: the owner's
  agents and the ones shared with a member; a **web-chat guest gets no cost**
  for the agent they chat with (they don't pay for it). A signed-in read at
  the public address.
- *Off*: `HATCHABOT_COST_BADGES=off` in .env hides the chips, the tooltip
  line and View by → Cost.

### Model prices

In Settings → AI → 💲 Model prices (also the "model prices" link on
Usage): the price list every cost in the app is
figured from, per model and per million tokens — input, output, cache read,
cache write (5-minute cache) — older models dimmed, with the date the prices
were checked against [Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing)
(`PRICES_CHECKED` in src/orchestrator/usage/pricing.ts) and the multipliers (cache
read 0.1× input, 0.05× on Opus 5.5, 0.025× on Fable 5.1; cache write 1.25×,
or 2× to the one-hour cache, the rate of a write an agent's transcripts say
went there).
Under it, what caching means in a conversation: every message re-sends the
whole conversation; while the cache holds it (about five minutes after the
last message, or about an hour for an agent set to the one-hour cache) the
part the model has seen is read from the cache at a tenth of the input price;
after a longer pause (or when the start of the prompt changes) the whole
conversation is written again at 1.25×, or 2× to the one-hour cache. So quick
back-and-forth is cheap, a message after a long pause in a very long
conversation is the expensive moment, and long conversations cost more on
every turn; the one-hour cache costs more for each write and needs fewer of
them, so it pays for an agent messaged every 10 to 50 minutes. Worked
example, Opus 4.8 and a 300,000-token conversation: read from the cache ≈
$0.15, written again ≈ $1.88 (≈ $3.00 to the one-hour cache), an answer of
1,000 tokens ≈ $0.03. Local models are $0; a model in use here with no price
is named as "no price known". The panel reads `GET /v1/model-prices` (the
server's own table), so the page and the server cannot disagree; a test
fails if a model the app offers (modelOptions' catalog) has no price, or a
different one, in pricing.ts.

### Recommended: one list of cost advice

Since v2.158.0 the cost, model and token advice is **one ranked list**,
**Recommended**, at the top of **Usage** (the header's Usage button), and each
agent's own items at the top of its **Usage** tab (docs/recommendations-design.md).
Each item is one decision: the concern in a sentence, its **evidence** (counts,
dates, the scorecard's evidence level), the **expected effect** in dollars a
month (on a Claude plan: tokens, or the API-price equivalent, said so), one
button that does it, **Details**, and **Not now**.

What it lists, in this order (then by money a month):

1. **A loop happening now** (the watcher's incident): what it burns a day at
   its pace since it began. *Pause the task* for a failing scheduled task,
   *Compact it now (keep the last 200 lines)* when it is stuck compacting.
2. **A budget at 100%** (paused, moved to a cheaper model, or over): what
   leaving it so means, and *Raise it to $X*.
3. **A spike today** (far above its usual day): *See it by the hour*.
4. **A rate-limited AI source**: one item for the source, naming your agents
   on it — not a line on every one of them.
5. **A budget past 80% before the month is half gone**: *Raise it to $X*.
6. **A switch that went worse** (the quality guard's switch-back card).
7. Savings: **a cheaper model** (only with evidence "ok" — at least 10 turns on
   its model over 3 days — and $5 a month or more, priced on the agent's own
   token mix; never for the Hatchabot agent itself), **a big conversation**
   (*Compact it now* over 250K, else *Cap it at 150K*; the saving is the tokens
   per call above the cap's compaction point × its calls a month, priced as
   cache reads — a lower bound), and **an agent over about $20 a month with no
   budget** (*Set a $X budget*, the suggested figure; it only warns).

**One cause, one item.** A loop stands for its agent's spike, its budget line
and its "tell me every $X" steps ("…which is also why it passed its budget and
passed $50 this month"), and for its conversation when it is stuck compacting.

**The buttons** make the change through the same route the Hatchabot agent's
card would — the model route (so the model ledger and the quality guard see
it; the ledger says *via recommendation*), compact, the context cap, the
budget, the scheduled task — and the click is the confirmation. Each one is a
line on the agent's Setup log ("done from Recommended"). A route that asks for
your second factor again at the public address still does.

**The Hatchabot agent's cards** for cost and model changes (`set_model`,
`compact_agent`, `set_context_cap`, `set_budget`, `set_spend_alert`, and
`set_cron_enabled` turning a task off) are items in this list now, marked
*Proposed by your Hatchabot agent* with its reason; when one proposes the same
change as an item, they are one item and its button confirms the card. Other
cards stay in the home screen's list. Its weekly review reads this list
(`list_recommendations`) and sends its digest from it.

**Not now** puts an item away until its cause changes — a new loop, a new
month or budget amount, a different suggested model or figure, a bigger
conversation (`POST /v1/recommendations/:id/dismiss`). On an item that is the
agent's card it cancels the card, as its Cancel did. On a spike it also clears
that warning.

**What moved out of Alerts.** Alerts keeps what needs you now, one line each,
linking to its item (**Recommended →** on the agent's Overview): a live loop,
a budget at 100%, and — new — today's spike. A budget at 80%, a "tell me every
$X" step and a rate-limited source are no longer Alerts lines (the step
messages still come, and the tile still says when its source is rate-limited).
An agent's Alerts lines are ordered by severity — what blocks it, then money
burning now — not by where the check sits in the code.

**Messages** keep what triggers them, with one shared rule: about one cause,
one message a day. A spike on an agent whose loop was told today (or is about
to be) is recorded and shown, not sent again ("told with its loop" on Usage).
Budget and step messages are as you set them.

`GET /v1/recommendations` (the machine owner's includes the machine's own
budget), `GET /v1/agents/:id/recommendations`. Built from what Hatchabot
already recorded: nothing is read from a container and nothing is woken.

### Budgets

**Tell me every $X** (v2.125.0, Chris: "warned each time the spend increases
by $100"): give an agent a step — $5 for a quiet one, $100 for a busy one —
and each time its spend this month passes the next multiple ($100, $200,
$300 …) you get a message on your Hatchabot agent's chat ("💵 "Stock Watcher"
has spent $212 in October — you hear every $100. On pace for $750.") and a
line in the tile's tooltip (until v2.158.0 also a 🔔 line under Alerts; a loop's
Recommended item now names the steps it caused). At most one message an
hour per agent: steps passed meanwhile come as one, with the latest total. It
counts from when you set it — steps already passed this month are not told —
and starts again on the 1st. Set it in the agent's Usage tab (Spending → Tell
me every $…), in Settings → AI → 💵 Budgets (a column for every
agent, and a row for the whole machine), by asking the Hatchabot agent
(`set_spend_alert`, a card), or for every new agent (Settings → Hosts →
Defaults for this machine, `HATCHABOT_NEW_AGENT_ALERT_EVERY`). The tile's
tooltip shows "🔔 Alarm every $100 · next at $300". `PUT /v1/agents/:id/spend-alert`
`{ every | null }`, `PUT /v1/spend-alert/machine`; `get_budgets` carries
`alertEvery`. It is separate from the monthly limit below; an agent can have
both.

**The monthly limit:** Since v2.121.0, an agent can have a **monthly budget** in US dollars at API
prices — the cost badges' figures (on a Claude plan an equivalent, not a
bill). Set it in the agent's **Usage** tab (Monthly budget), in Settings → AI
→ 💵 **Budgets** (every agent of yours in one table: this month, last
month, a month at its pace now, and a suggested budget about 1.25× that,
rounded), or ask the Hatchabot agent (`set_budget`, a card you confirm).

A model with no known price (the price list holds Anthropic's models only, so
any OpenAI or Google model) cannot be measured in dollars. Budgets shows "no
price known" instead of $0.00, and saving a limit or a step on such an agent
says it cannot be enforced. The tokens are kept per day, and the machine's total
says how many agents it leaves out.

**Where the messages go:** to you personally, on the first that exists: your
Hatchabot agent's bot, then the agent's own, on Telegram, Discord or Slack
wherever you are linked. With none of those, Budgets says so beside an alarm you
have set and when you save it: no message will come, a limit still acts, and
the Alerts line and the tile's tooltip are what you have.

- **At 80% and at 100%**: one message on your Hatchabot agent's chat; at 100%
  a line under Alerts, and before mid-month an 80% budget is a
  [Recommended](#recommended-one-list-of-cost-advice) item ("Used 84% of its
  $50 budget for October ($42.10) — on pace for $63"). Until v2.158.0 80% was
  an Alerts line too. Each is said once a month per budget amount; a new amount
  warns afresh.
- **At the limit** — your choice per budget: **warn me** (the default: it keeps
  working), **cheaper model**, or **pause it**. *Cheaper model* (v2.124.0)
  moves it to the cheapest model its AI source offers that its runtime can
  use, live, until the 1st —
  it keeps answering; its own model comes back on the 1st or as soon as the
  budget is raised, and a model you set by hand wins for the rest of the
  month. A class that moves it to another AI source and off the cheaper
  model (to the class's own model, or to a source without the cheaper one)
  ends the switch as the class's doing, not yours: once it is rebuilt on that
  source, the next check moves it to that source's cheapest model if one
  costs less, and the class's model comes back on the 1st (a class with only
  a source puts back the model you chose, if that source offers it and can
  run it). A model you set by hand after that wins for the rest of the month
  too. A class whose model is the cheaper one keeps it when the switch ends.
  Stopping and starting it, or archiving it, keeps that promise: an
  archived agent gets its own model back on its record at once. The switch is
  in the model ledger as Hatchabot's ("budget"): the
  quality guard gives it no verdict and no switch-back card, and Right-size's
  savings leave it out. *Pause it*: Paused, the agent is stopped as the Stop button
  does (its tile: "Paused — its monthly budget is used up"), not in the
  middle of a turn if it can help it: it waits for three quiet minutes, but
  no more than 20 minutes after the limit is reached, so an agent in a loop
  is still stopped. While it waits you get the 80% message, saying it pauses
  shortly. An asleep agent is paused without being woken. It starts again on the **1st of next month**, as
  soon as the budget is **raised** (or removed, or set to warn), or when you
  **start it** — then it runs on until the 1st. A rebuild that brings it up
  while it is still over pauses it again. Telegram keeps messages sent to a
  paused agent for 24 hours, and **whoever writes to it gets one reply** from
  its bot (direct chats; at most once a chat every 12 hours): "⏸ Trip Planner
  is paused: it has used its budget for October. It is back on November 1, or
  sooner if its owner raises the budget. …". Nothing is confirmed to Telegram,
  so the agent still gets the messages when it is back within the day. Telegram
  shows only the first 100 waiting messages without confirming them, so with
  100 waiting, whoever writes after them gets no reply; the agent's Activity
  says so.
- **New agents** can start with a budget: Settings → Hosts → Defaults for this
  machine → *Monthly budget for new agents* — "50", "50 pause" or "50 cheaper"
  (`HATCHABOT_NEW_AGENT_BUDGET`). The Hatchabot agent's only warns.
- **The whole machine**: the machine owner can give this Hatchabot one
  budget (every agent's spend, everyone's) in the same panel; "pause it" there
  pauses every agent but the Hatchabot agent. Its line is on the Hatchabot
  agent's tile. An agent's usage is read from its own container, so one
  agent's figures can reach this budget: once it is reached, its message, that
  line and its card in Usage → Recommended name any agent with more than half
  of the month's spend, with its account when it is another's, and say how to
  undo it: set the budget to warn (the card's first button), or raise it, and
  look at that agent on the Usage page and in its Activity, or ask its account
  to (only an agent's owner can open them, or stop it). Warn stays until you
  set it back, nothing does on the 1st, so set it to pause again then (or to
  cheaper model, if that is what warn replaced). An agent its own pause budget
  also holds stays paused. An agent it moved to a cheaper model says so under Alerts on
  its own tile, to its owner: "On claude-haiku-4-5 until December 1: this
  Hatchabot's monthly budget moved it — raise that budget to switch back now"
  ("ask the machine's owner" to an owner who is not the machine's).
- **Your Hatchabot agent** is never paused (it is how you manage the others):
  its own budget can only warn.
- **The month** is the calendar month in the machine's time zone. Spend is
  read every 10 minutes, from the usage sampler's hour buckets, and kept per
  day (`agent_cost_days`), so the month's first days still count after the
  sampler's 30 days have moved on. A skill practice run's spend is added on
  the day it ran (`practice_usage`), as soon as it answers: its transcript
  went with its temporary folder, so the sampler never counts it.
- **API**: `GET /v1/budgets`, `PUT /v1/agents/:id/budget` (`{ usd | null,
  atLimit: "warn" | "pause" | "cheaper" }`; the one left out stays as it is),
  `PUT /v1/budgets/machine` (the machine owner).
  Budget changes are recorded with compactions and caps (`tokenActions`).

## Your Hatchabot agent (the manager)

Until you have one, a box at the top of the home screen offers **Set it
up**: a management agent of your own, one per account. It is an ordinary OpenClaw agent, so it runs on
**whichever AI source you have** (Claude, OpenAI, Gemini or a local model),
has the full console, remembers how you like things run, and can have a
Telegram bot added later. A click on its icon opens its chat.

It can look at everything about your agents (health, logs, usage, their files
and memory) and it can *prepare* changes: archive, rebuild, switch AI source,
scheduled tasks, images and the rest. It cannot carry any of them out. What it
prepares appears under **Alerts**, on the home screen and above the
conversation, and happens only when you press **Confirm**, with your own
sign-in. Replying "yes" in its chat approves nothing, on purpose.

**It finds the agent you were talking to.** Ask it *"Remind me which agent I
was talking to about real estate"*: it searches the conversations of all your
agents for that and for other ways to say it ("house", "mortgage",
"listing"), and answers with the agent, when it was and what was said. It is
the same search as **🔎 Find** on the home screen
([Find a conversation](#find-a-conversation-which-agent-was-it)). The lines it
finds go to the AI your Hatchabot agent runs on; the search on the home screen
sends nothing anywhere.

**It tells you what to add.** Naming what to delegate is the hardest part of
starting, so the app hands that question to the one thing that can answer it
from evidence: *Not sure what to make? Ask Hatchabot what you're missing* — in
the New agent panel, and on the home screen while the fleet is small. It reads
your agents first and suggests what is **missing beside them**, saying what made
it think so; with nothing to go on it asks two or three short questions instead.
What you like becomes ordinary `create_agent` cards — one per agent, nothing
created until you Confirm. Its Monday check goes further: it looks at the three
busiest agents' logs for one being asked things outside its job, or carrying
two, and offers the split with the evidence quoted.

**It tells you what happened.** When a change it filed is confirmed or
cancelled, and when a background build ends, Hatchabot posts a short note into
the agent's own conversation, so the console says how it went instead of going
quiet. Give the agent its own Telegram bot (its **Telegram** tab) and a
waiting change is also pushed to your phone through that bot — one way:
nothing is ever approved from Telegram, the card is still pressed in the app.
It can also read the outcome of anything it filed with `list_proposals`.

Three things keep that true even if the agent is misled by something it reads
(details in `docs/ops-agent-design.md`):

- **A limited key.** Its key to Hatchabot can only read and propose.
- **No internet.** Its container reaches only a small Hatchabot server. That
  server offers the tools, and a filtered route to its own AI provider (plus
  Telegram, if it has a bot).
- **Locked-down tools.** No shell, web or browser tools.

More about it:

- **Cards say who and how risky.** Each card says who prepared it and how much
  care it deserves ("Restarts or interrupts something", "Read carefully"), and
  shows the agent's own reason, marked as its words.
- **Approve from your phone.** Give the Hatchabot agent its own Telegram bot
  (its **Telegram** tab) and you can ask it for a change from anywhere;
  Hatchabot also pushes what needs you — someone asking to join, a card
  waiting — down that channel. The confirmation itself happens in the app,
  where the card says who prepared it and what it will run. (The separate
  Telegram management bot that used to carry Confirm/Cancel was removed in
  v2.0.0.)
- **It can search the web without having internet.** Hatchabot runs the
  search, and the agent can open only the results that came back.
- **A morning fleet check** is set up as an ordinary scheduled task (08:00).
  Pause or delete it from its Schedule tab.
- **Tampered safety settings pause it.** If someone loosens its tool settings
  from the console, Hatchabot notices within minutes and pauses its access.
  **Rebuild** restores the settings.

**It diagnoses from the code on this machine** (v2.135.0–v2.139.0). Describe
what went wrong, quoting any error, and it starts with the known problems:
`check_known_problem` matches the symptom against the playbook
(docs/troubleshooting.md, shipped with every release) and answers with the
entries it most likely is (three at most), in full: how to check, the cause,
the fix, the release that fixed it, and the playbook file each is in. The
playbook it reads is the one of the release this machine runs, so a problem
found or fixed since is not in it: upgrade, or read the newest on GitHub.
It returns nothing rather than something wrong. Then it can read further:
`get_diagnostics`, and `search_source` and `read_source` over the code and
docs of the release installed here (never `.env`, data, backups or
`node_modules`; the knowledge pack is searched first). It tells a setting or
the machine from a bug. For a bug, `prepare_problem_report` saves a private
draft with its diagnosis, its confidence and a suggested patch, and lists
any playbook entries it may be; you review it under
[Report a problem](#when-something-goes-wrong-report-a-problem-and-the-knowledge-pack).
Only you send a report.

It is also pinned to the OpenClaw version it was created on, so a bad upgrade
can't take your manager down with the fleet. Secrets, deleting agents,
promoting a base image and accounts stay in the app.

Until you set one up, that box offers to: **Set it up** (it needs an AI source).

## Right-size: the model steward

Each agent should run on the **least capable model that does its job well**.
Your Hatchabot agent looks after that as one of its main jobs, in both
directions: a cheaper model for an agent that is overserved, a stronger one
for an agent that struggles. Every change is still a card you Confirm.

**What it reads.** Two tools, both cheap and both yours only (a family member's
manager sees their own agents and the sources they may use):

- `get_model_scorecard` (`GET /v1/model-scorecard`): one row per agent — what
  it is for (a Purpose, Role or Mission section of its SOUL.md or AGENTS.md,
  else its one-line description), awake or asleep, source, model and whether
  it is set on the agent or follows the source, then the last 30 days: calls,
  input / output / cache tokens, cache share, context size per call (median
  and 90th percentile), share of turns that used tools and tools per turn,
  error counts, scheduled tasks, the same use for a month at API list prices,
  its share of a Claude plan, and cheaper models on the same source with the
  monthly saving. `evidence` says whether the current model has enough history
  to judge (none / thin / ok); `byModel` shows before and after a switch.
  At most 40 rows (costliest first), rounded, so a review costs few tokens.
- `get_model_options` (`GET /v1/model-options`): per source, the models it
  offers with input / output / cache-read prices and one line on what each is
  good at (prices from Anthropic's pricing page, 2026-10-03; larger models
  are more reliable at tool use).

**Where the figures come from.** The usage sampler already reads each running
agent's transcripts every pass; it now keeps a 30-day profile from that same
read (no extra command in the container). The scorecard is built from those
stored profiles, so a review runs nothing in any container and **never wakes a
sleeping agent**: an asleep agent shows its last reading and its age.

**What the error counts are.** Counted from the transcripts, never their text:

| Count | What it is |
|---|---|
| `malformedToolCall` | OpenClaw rejected a tool call the model wrote ("Provider completed tool call with malformed JSON arguments", incomplete tool calls) |
| `failedTurns` / `failed7d` | turns that ended in an error, and failed or truncated turns in the last week |
| `rateLimited` | refused for a rate limit: the source's limit, not the model's fault |
| `providerError`, `aborted`, `truncated` | other provider failures; stopped before answering; ran out of output room |
| `toolFailed` | tool results that came back as errors (a bad argument, or the tool itself failing) |
| `retried` | failed calls OpenClaw retried within the turn (not counted as failed turns) |
| `httpFailed8d` | non-429 HTTP failures the gateway log showed (8 days kept) |

They are signals, not verdicts: a tool failing can be the tool's fault, and a
turn that went wrong without an error (a poor answer) is not counted at all.

**How it decides** (its AGENTS.md section "Token stewardship" — called "Model
stewardship" until v2.120 — kept current on every build; see Token steward below): read what happened to earlier changes first (`get_model_changes`,
below); match purpose and tool use to the options; prefer no change when
evidence is thin or the saving small; never move an agent with heavy tool use
or recent errors to a smaller model without saying so; propose a stronger
model (or "switch back") when an agent struggles; one `set_model` card per
agent with a `why` that states the evidence and the saving; on a Claude plan
the saving is room in the plan, not money.

**The weekly review.** A scheduled task on your Hatchabot agent, "Weekly token
review" ("Weekly model review" until v2.120, renamed in place), Mondays 09:00 in the agents' time zone (`HATCHABOT_TIMEZONE`, else the machine's), made when the agent is built and listed with its other
tasks. Its short report goes where the agent already reaches you (its Telegram
chat if it has one, else its conversation in the app): the Right-size line
("Saved by cheaper models: ≈ $X this month", below) when there is a saving, the proposals
it filed, the estimated monthly saving, changes that went worse, and the agents
it left alone and why. (A task made before this release keeps its message; its
notes, which ask for the line, reach it at its next build.)
`HATCHABOT_MODEL_REVIEW=off` in the settings file removes it at the next
rebuild (it is made once: delete it by hand and it stays deleted until the
setting goes off and on again).

**The change ledger** (`get_model_changes`, `GET /v1/model-changes`). Every
change of an agent's model is recorded, by whichever path: a `set_model` card
(prepared by your Hatchabot agent or your chat, confirmed by you), the agent
sheet's picker or the bulk action, the API or CLI (a `why` in the body is
kept), a source's new default (the agents you switch with it, and every agent
that follows the default, any account's on a shared source), a class
(assigned, or edited) and a source switch. Each row says who decided (`by`:
owner, agent, hatchabot), how it arrived (`via`: app, api, proposal, guard,
backfill), why, and the OLD model's figures at that moment from the stored
profile: turns and calls per day, tools per turn, the share of turns that
failed (not counting rate limits; cut-off answers count), malformed tool calls
per turn, tool failures per tool call, context per call, and a month at API
prices.

A week after the change, or as soon as the new model has 20 turns, the new
model's figures are read the same way, from the change to now (or to the
agent's next change), and the change gets a verdict:

| Verdict | When |
|---|---|
| `kept-ok` | at least 5 turns on the new model and none of the rates below rose |
| `worse` | failed turns up 5 points (and at least 2), malformed tool calls up 2 points per turn (at least 2), or tool failures up 10 points per tool call (at least 3). With the old model's figures unknown: 10%, 3% and 25% |
| `not-enough-data` | fewer than 5 turns on the new model, or no reading since the change; looked at again for 30 days |

Deltas, because the usual rates are low; a floor of real counts, because one
bad afternoon is not a trend; a higher bar for tool failures, because the tool
can be at fault. Rate limits never count: they are the source's.

**The quality guard.** Two parts, both mechanisms:

- *On the card.* A `set_model` card shows the scorecard's evidence for that
  agent (days, turns, tools per turn, context, errors, the month now and on the
  new model). For a downgrade (a cheaper or smaller model) it adds the risks,
  plainly: **thin evidence** (the scorecard's none or thin: under 10 turns or 3
  days on the current model), **heavy tool use** (over 3 tools per turn, or
  tools in over half the turns), **recent errors** (failed turns this week that
  were not rate limits, malformed tool calls in 30 days). You still decide; the
  management agent is told the same in the tool's answer.
- *After the switch.* A change whose verdict is `worse` gets ONE switch-back
  card from Hatchabot itself, in Alerts, marked "Prepared by Hatchabot's
  quality guard", with the before and after figures; the manager's Telegram
  (or Discord) says something is waiting, as for any card. Nothing switches
  until you confirm. No card for a change that was itself a switch-back, for
  an agent that has moved on to another model since, or when its source no
  longer offers the old model; Cancel means the guard does not ask again about
  that switch.

**The realised saving.** For each switch to a cheaper model: the tokens the
agent actually used on the new model since the switch (to its next change) ×
the price difference at API list prices, summed for the calendar month. On a
Claude plan nothing is billed per token, so it is "≈ $X at API prices" with
its share of what the source carried that month: room in the plan, not money.
Upgrades are not netted off. It shows as one line on Usage
("Saved by cheaper models: ≈ $12.40 this month"), opens the weekly review's report, and is
in `get_model_changes` (`savings`).

**Where the figures come from.** The usage reader keeps each model's counts
per UTC hour for the 30 days (only hours with something in them), so a
model's use from a switch on is a sum of hours. Nothing new runs in a
container, and nothing wakes an agent: an asleep agent's verdict and saving
come from its last reading.

**Before the ledger.** At start-up, Hatchabot seeds it once (idempotent) from
the `set_model` cards confirmed in the last week, and, where an agent no
longer runs that card's model, records the later change made in the app or
through the API, timed from the last use of the card's model and marked
approximate.

## Token steward

Your Hatchabot agent supervises how your agents use AI: not only which model
each runs (Right-size, above) but how big their conversations grow, whether
the prompt cache works, what their scheduled tasks cost, how much of every
turn is instruction files, and **loops** — the same work repeated without
progress. It warns you, and proposes the fix as a card you Confirm. Hatchabot
itself watches for loops between reviews and puts them under **Alerts**.

Why (a 30-day measurement of a real household's running agents, October
2026): context was 93–98% of a heavy chat agent's bill; those agents carried
200–700K tokens into every call and never compacted (OpenClaw compacts only
near the model's 1M window); a turn's first call read the cache back 12% of the
time against 96% inside a turn; a 100,000-token cap was the largest single
lever (−42% to −60%). And that day a `/compact` sent to one agent on
Telegram could not summarise its 446K conversation within OpenClaw's 5-minute
limit for a chat message, so OpenClaw retried it every ~5 minutes for hours —
spending tokens each time — while Telegram showed nothing.

### What it reads

- **`get_token_health`** (`GET /v1/token-health?agent=&limit=`): one row per
  agent of yours, costliest first.

**Context now** (v2.165.0), at the top of the Usage page: one line per agent —
its model, how big its **main conversation** was at its last call (the
Telegram DM and the console), the model's context **window** as the agent's
OpenClaw states it, its **cap**, how **full** it is (against the cap when there
is one), and how much its calls carried over 30 days: the **median call** (half
carried less, half more). Every call carries the whole conversation so far, so
this is what it costs. Over 80%
full is marked: the agent is close to compacting. The **Cap** menu sets a cap
(100K to 500K, below the model's window) or takes it off (None), after saying
what it does: OpenClaw then compacts at about the cap less 20K, and a
conversation already past that compacts before its next turn. A local model
has no menu. From this same read, about hourly while the agent runs; nothing
is woken for it.

  | Part | What | Source |
  |---|---|---|
  | `conversation` | context per call (input + cache) on its conversations — median, 90th percentile, largest, in thousands; the share over 100K; the main conversation (Telegram DM and console share it) at its last call; the largest one; compactions in 30 days | the transcripts |
  | `contextCap` | the cap Hatchabot stored, whether it is in the agent's settings, and what it compacts at | Hatchabot |
  | `cache` | cache reads ÷ everything carried in, on a turn's first call within 5 minutes of the previous call, and inside a turn (0% after a longer pause is normal on the 5-minute cache, Anthropic's default; an agent set to the one-hour cache reads it back for about an hour, at 2× input for each write) | the transcripts |
  | `cost30d` | 30 days at API list prices, split by what started the work: a person's turn (`chat`), a follow-up (a command finished, a sub-agent settled, restart recovery), scheduled (its own runs, a task delivered into the conversation, heartbeats) | the transcripts × pricing.ts |
  | `scheduled` | tasks, runs in 30 days, failures, re-runs; per task runs a day, cost a run, failures, the failing streak, re-runs | OpenClaw's run receipts + the transcripts |
  | `instructions` | the size of each file OpenClaw puts into every turn (AGENTS, SOUL, IDENTITY, USER, MEMORY, TOOLS), what it actually injects (20,000 characters a file, 60,000 in all), about how many tokens, and which are truncated | file sizes |
  | `thinking` | the configured level (the agent's, its model's, or the default) and the share of conversation calls that thought | openclaw.json + the transcripts |
  | `loops` | the loop signals below; `active` = still going | below |
  | `incidents`, `flags` | open incidents; `large-conversation`, `compact-now`, `cache-break`, `big-instructions`, `task-failing`, `thinking-heavy`, `loop` | |

- **`get_incidents`** (`GET /v1/token-incidents`): the loops Hatchabot's
  watcher found, open first, then those that stopped in the last week.

Everything is read on the usage pass Hatchabot already makes every 10 minutes:
the same transcript read, plus the instruction files' sizes (in characters, as
OpenClaw's limits count them; `TOOLS.md` only on an OpenClaw that still puts it
in the prompt: it is left out from 2026.9.6 on), openclaw.json,
OpenClaw's scheduled-run receipts and its chat-app ingress queue (counts and
times only — never message text, payloads or chat ids), plus the loop lines
of the gateway log that pass already reads. Stored, so a review **runs nothing
in any container and wakes no agent**; an asleep agent shows its last reading
and its age.

### Thresholds

All in `THRESHOLDS` (src/orchestrator/usage/tokenHealth.ts), tested.

| Check | Threshold |
|---|---|
| Large conversation | median context per call ≥ 150,000 |
| Compact now | the main conversation ≥ 250,000 |
| Suggested cap | 150,000 (compacts at about 130,000); caps from 50,000 to 1,000,000 |
| Cache break | a turn's first call within 5 min hits < 50%, over ≥ 10 such calls |
| Big instructions | ≥ 40,000 characters injected a turn, or any file truncated |
| Instruction file near its limit (the agent's Alerts, owner only) | a file at 85% of what OpenClaw puts of it in every turn (17,000 of 20,000; USER.md 3,400 of 4,000 from OpenClaw 2026.9.7), or all of them, each counted at most at its own limit, at 51,000 of 60,000; the limits set in `openclaw.json` (`bootstrapMaxChars`, `bootstrapTotalMaxChars`) instead when there are; characters as OpenClaw counts them, trailing blanks left out; read only, said on the trail once per change |
| Thinking-heavy | thinking in > 50% of ≥ 10 conversation calls |

### Loop signals

| Signal | When | Source |
|---|---|---|
| `channel-retry` | the same chat-app message stalled past OpenClaw's handler limit and retried ≥ 3 times; going while its last stall is under 15 minutes old or the queue still holds it | the gateway log ("applying retry policy (handler-timeout)", "keeping for retry", "dead-lettered") and the ingress queue's attempts; a manual compaction starting with it marks it a compaction |
| `compaction-failing` | ≥ 3 failed compactions within 6 hours | the gateway log ("context-engine compaction failed" and kin) |
| `task-failing` | a scheduled task failing 3 runs in a row, or started again within 15 minutes of an error 3 times in a day | OpenClaw's run receipts |
| `consult-ping-pong` | two agents consulting each other ≥ 6 times, both ways, each within 10 minutes of the last | Hatchabot's own consult records |
| `tool-loop` | a turn with ≥ 80 tool calls, or a run OpenClaw's loop guard stopped | the transcripts |
| `model-failing` | ≥ 5 model calls failing in a row, rate limits apart | the transcripts |
| `rate-limited` | ≥ 5 rate-limited in a row: shown, not an incident (the source's banner says so) | the transcripts |

A signal is news while its last occurrence is under 6 hours old (15 minutes
for a channel retry); the report lists the last 7 days.

### The watcher: Alerts, without waiting for the weekly review

After each usage pass Hatchabot opens an **incident** for every signal that is
still going: a line under Alerts on the agent ("Stuck: Telegram message
retried 12 times since 08:19 — compacting a 446K conversation takes longer than
the 5-minute limit"), with the fix, and the tile marked 🔁 "Stuck in a loop".
It is told once on the manager's Telegram (else the agent's own), at most 3
incidents an hour per owner (the rest when the hour allows). A consult loop
belongs to the pair: one incident naming both agents, shown on both tiles,
told once and cleared once. When the loop
stops, the incident clears itself; a loop that starts afresh is a new one.
Deterministic: no model is asked, and nothing is changed on any agent.

### The changes it proposes (cards; never automatic)

- **`compact_agent`** (`POST /v1/agents/:id/compact`, `mode` summarise | lines,
  `lines`): Hatchabot runs `openclaw sessions compact agent:<slug>:main
  --agent <slug> --timeout 1800000 --json` in the container itself — the
  gateway's own compaction, not a `/compact` in chat, so no chat-app limit
  applies. *summarise*: the model writes a summary (minutes; in the
  background; the result reaches your chat). *lines*: `--max-lines N` keeps the
  last N transcript lines (seconds; the older detail is gone from the
  conversation, MEMORY.md keeps what it saved). **The in-flight retry problem:**
  each retry of a stuck `/compact` starts the same compaction again and aborts
  whatever compaction is running. So when the agent's channel retry is looping,
  *lines* runs at once — it finishes long before the next retry, and the
  retried `/compact` then has a small transcript and goes through — and
  *summarise* waits for the next stall (the moment OpenClaw has just cut off
  the retry's own attempt), starts right after it, and says plainly if the next
  retry aborted it anyway (the card recommends *lines* in that case). One
  compaction per agent at a time; a busy session is tried again three times, a
  minute apart; the agent must be running.
- **`set_context_cap`** (`PUT /v1/agents/:id/context-cap`, `tokens`, null or 0
  to remove): OpenClaw compacts before a turn once a conversation reaches its
  context budget less a reserve (20K, at most a quarter); the budget is the
  model's window unless its entry under `models.providers.<provider>.models[]`
  has `contextTokens` (the 2026-10-04 test: 150,000 on Sonnet 5 = compaction at
  130K). Hatchabot stores the cap per agent and writes that entry for the model
  the agent runs: at once if it is running (a hot reload), on the next usage
  pass after it wakes, at every rebuild, and again when its model changes. It
  writes with `openclaw config set … --expect-current-json` (or
  `--expect-current-absent`), so a hand edit made meanwhile is never
  overwritten ("changed by hand"; it retries at the rebuild); taking the cap off
  removes only Hatchabot's row (a richer hand-made row keeps everything but
  `contextTokens`). Not for a local model.
- **Stopping a stuck retry:** OpenClaw 2026.9.6 has no supported way to cancel
  a pending chat-app event — `openclaw channels dead-letters` only lists and
  resubmits events that already failed — so there is no such tool, and
  Hatchabot does not touch its queue's database. The retry ends by itself after
  8 tries and 24 hours, when the message finally goes through (after a
  compaction, above), or at a rebuild with the longer limit (below).

Both cards are recorded like model changes (`tokenActions` in
`get_model_changes`): who (owner, agent, hatchabot), how (app, api,
proposal), why, and before and after — the conversation's size before and
after a compaction (summarise) or the lines kept, a cap's old and new value
with the context figures at the change.

### The fleet default: 30 minutes for a chat message

Every agent's container gets `OPENCLAW_TELEGRAM_SPOOLED_HANDLER_TIMEOUT_MS=1800000`
(OpenClaw's own is 5 minutes): how long a Telegram message may take to get
going — a `/compact`, a long download — before OpenClaw gives up on that try
and retries it. It applies at each agent's next rebuild; an agent's own
Environment value wins; `HATCHABOT_CHANNEL_HANDLER_TIMEOUT_MS` changes it
(`off` = OpenClaw's 5 minutes). The cost: a message that is truly wedged now
holds its chat for 30 minutes before its retry, not 5. Slack and Discord use
the same ingress drain with the same 5 minutes, but their 2026.9.6 plugins
pass no limit and read no variable, so there is nothing to set for them.

### How it decides

Its managed AGENTS.md section **"Token stewardship"** (it replaced "Model
stewardship" in place at each manager's next build): loops first (say so at
once, with the fix); then conversation size (compact-now → `compact_agent`;
large and uncapped → `set_context_cap 150000`); the cache (a break is
OpenClaw's, not the agent's: a smaller conversation shrinks what each break
costs); scheduled tasks; the model (the Right-size procedure); instruction
files (suggest trimming, never rewrite another agent's files unasked);
thinking (mention only); budgets (`get_budgets`: suggest one for an agent
costing more than about $20 a month without one, say why an agent is over 80%
early; Hatchabot itself sends the 80% and 100% messages). The weekly review, **"Weekly token review"** (Mondays 09:00), covers all
of it and opens with the savings line. A "Weekly model review" task made by an
earlier release is found (by Hatchabot's record of it, or by its old name) and
renamed and reworded in place at the manager's next build — one patch, so its
schedule, delivery and on/off stay as they were, and never a second task; one
you deleted by hand stays deleted.

### The manager's tile

The Hatchabot agent's tile carries a small gold star in the middle of its left
edge and a stronger gold edge (`--ops-ring`, darker than the accent on white, a
deep gold on dark); its tooltip says "Hatchabot — supervises your agents' AI
use". The left edge's middle is the one spot no other mark reaches (unread on
the top-left corner, quiet-for and shared on the bottom-left one, the cost chip
on the top edge, needs-you on the top-right corner, chat-app marks along the
bottom from the right), so the star stays clear with all of them present.

## Creating & talking to agents

**Telegram is optional, and off unless you ask for it.** A new agent made in the
app uses no bot unless you tick **Use Telegram** in the New agent form (a clone, a template and an
app from a repo start the same way). You
talk to it by clicking its icon, which opens its OpenClaw console, and the
results of its scheduled tasks arrive there (the blue dot on its icon), not on
your phone. The command line keeps its old default: `hatchabot create <name>`
takes a bot, and `--no-telegram` goes without. Add a bot later from
its Telegram tab (**Connect**: instant from your pool, or paste a
BotFather token) when you want to reach it from your phone or invite people.
**Remove…** on the same row detaches Telegram. A pool bot returns to its own
pool, which may be the household's shared pool. Hatchabot tries to save a
pasted token in the agent owner's pool and tells you if it had to forget it.
Goodbyes are best effort. Every outstanding invite for that agent expires,
including web-chat invites. You can keep talking to it in the app.
Memory is untouched either way. A bot-less agent's backups and shared copies
work as usual; moving one to *another Hatchabot server* needs a bot, so use
Download copy → **A copy to run elsewhere** and import it there.

To create an agent, tap **+** in the web app: name it, optionally answer
"What is it for?" (that text becomes its persona), pick an AI source, and —
when more than one host exists — pick where it runs ("Runs on"). Its memory
is shared: OpenClaw gives an agent one memory, reachable from every
conversation it has, so what anyone tells it may come up with the others.
Everyone who joins is told so. (Until v2.107.0 there was a "Keep memory
private" switch; it only changed an instruction to the agent, so it was
removed — for something private, give that person their own agent.)

An agent that is on Telegram has its own bot — its identity there. Telegram has no
API to mint bots, so normally you're walked through creating one at
[@BotFather](https://t.me/botfather) and pasting its token (~60 seconds).
When you delete the agent, the bot still exists on Telegram's side — and its
token isn't lost: delete parks it in the Bot pool by default (API callers can
opt out with `?recycleBot=0`, and the CLI with `hatchabot delete --no-recycle`,
which forget a bot you gave it; one leased from the pool, on any messaging
app, goes back there anyway), ready for a future agent.

Bots outlive agents by default: **deleting an agent parks its bot in the Bot
pool** (⚙ Settings → Messaging → Telegram) — pool-leased and hand-pasted alike —
and when the pool leases it to the next agent, the bot's display name updates to
that agent's name automatically. **Bots are personal**: a token belongs to
whoever minted it at BotFather (they can rename or revoke it any time), so each
user leases only their *own* parked bots plus **shared** house bots explicitly
donated for the whole server. With Telegram's ~20-bots-per-account ceiling,
every recycled slot counts; remove a bot from the pool if you truly want its
token gone. You can also pre-stock the pool there (paste BotFather tokens;
verified before storing), after which creation grabs a bot instantly — the pool
says "N instant bots ready", the New agent form how many are ready, and there
you can opt out per agent for a bespoke @handle. (Server-side stocking:
`HATCHABOT_SECRET_KEY=… npx tsx scripts/pool-add.ts <token>…`.)

**Use only my own bots** (⚙ Settings → Messaging → Telegram, v2.165.0): a tick per person.
Your agents then never take a **shared** house bot, even when it is the only
one free — they ask for a BotFather token (or go without Telegram) instead.
The "ready" counts you see (the create form, the pool page) follow the choice.
Shared bots stay listed under "Free — shared with you", marked as not for
your agents.

**A recycled bot keeps its old chat.** When a pooled bot is leased to a new
agent, Hatchabot renames it, clears its description and command menu, and posts
a marker to everyone who talked to the previous agent ("this bot is now X —
anything above this line was a previous agent"). It cannot remove the old
conversation: the Telegram Bot API only deletes individual messages under **48
hours** old (`deleteMessage`, or `deleteMessages` for up to 100 at once), and
there is no method that clears a chat or starts a fresh thread — renaming a bot
changes nothing about the history already in someone's client. The marker
message therefore tells the person how to clear their own copy, which is the
only control that exists. If a clean slate matters, mint a new bot at
@BotFather rather than recycling one.

**Whose bot is whose**: a bot you park is *yours* — only your agents lease it,
and only you (or the machine owner) can remove it. Any account may park one it
minted at @BotFather. Ticking **Share with everyone on this server** donates it
to the house pool instead, which is the machine owner's call and hidden from
other accounts.

**Group chats**: two @BotFather settings gate a bot in a group —
`/setjoingroups` Enable and `/setprivacy` Disable (privacy left on = the bot
only sees /commands and @mentions). Neither is settable by API, but the
agent's Telegram tab → **Group chats** shows the quick-help steps and a
live check of both toggles for that bot (re-add the bot to existing groups
after flipping privacy — Telegram isn't retroactive). The same panel sets
**who may talk to it in groups**: *Members only* (default — the group is a
shared surface for people you've admitted; accidental addees are ignored),
*Nobody*, or *one chosen room*: the people you've admitted, in that one
group (a single chat id) and no other. Both answer only an @mention. DM
pairing stays the core access model. A change here applies on the next
Rebuild; whom you let in or remove, at once, and with nobody let in it
answers in no group.

**Several agents in one room** is supported: point each one at the same room
and the panel names the others already there. Each agent is its own bot and
answers only its own @mentions, so a board room can hold a minutes-taker, a
legal advisor and a bookkeeper at once. One limit comes from Telegram itself —
it never delivers one bot's message to another bot, so agents in a room cannot
read each other's replies. When they need to consult each other, connect them
as **peers** (A2A) instead; that path is direct and doesn't go through the
room.

**Linking two agents.** In an agent's **Sharing → Other agents it can ask**,
pick one of your other agents (alphabetically; a sleeping one is marked
*asleep, wakes when asked*, since a question wakes it; a stopped one answers
once it is started, and a failed one once it runs again), choose what it may do, and press
**Apply**: the link is saved at once and the agent joins the list below, which
says of each one in words what it may do and whether the link goes both ways.
**It can ask this agent too** makes the link go both ways (it is ticked when
the other agent can already ask this one). When the other agent may also have
this one act on what it asks (set on its own sheet), the tick and the list say
so, and unticking it asks first, since that acting goes too. Press **Edit** beside a linked agent to fill the ticks with its current
permissions, change **may act** or **can ask back**, then press **Save changes**.
Picking that agent again in the menu works too; its **×** takes the
link away in both directions, after saying what stops. While a change is being
saved, Apply, Edit and the ×s wait for it; if it fails, the error is said and the list
is read again, so it shows what was saved. Only an agent that asks
needs a rebuild (its call-agent tool and list of agents to ask are put in then):
after Apply or × the app offers to rebuild each one that needs it, by name (both,
for a link both ways), and a sleeping or stopped one takes the change at its next
start. One that cannot be rebuilt just now (failed, or being set up) is not offered
one: it takes the change at its next rebuild or start. A rebuild refused for one
agent is said by its name, and the others still go ahead. When another operation
is already running on it (say a change on another agent's sheet just started its
rebuild), look at its card once that ends: if it still says *peer changes need a
rebuild*, rebuild it. **⚡ Bulk actions → Connect to each other** links a whole selection at once.

**What a peer may do.** A consult is relayed as *untrusted* input: the peer
answers from knowledge and is told not to act on it, because anything that can
steer one agent — an injected email, a message from someone in its chat —
would otherwise reach into another agent's mail, files and calendar. For a pair
you drive on purpose (a QA agent resetting the system it tests), tick **may act
on what this agent asks** for that agent in the asking agent's **Sharing** tab:
one direction (the other way is set from the other agent's own sheet), both
agents yours, confirmed in the app, and recorded in the timeline. It never
relaxes the rule against handing over credentials. A consult runs the peer's
whole turn inside `HATCHABOT_A2A_TIMEOUT_MS` (120 s by default) — raise it for
tool-heavy work.

Open the agent's **Telegram** tab and press **Open in Telegram** (or
**Telegram Web**, for a computer without the app) and say hi. Your first-ever message claims
the agent as yours; later agents recognize your Telegram account from birth
and answer immediately. Send `/new` in Telegram to start a fresh
conversation (file edits apply to new conversations).

Three files define an agent, all editable in the app: **SOUL.md** (who it
is — the persona), **AGENTS.md** (how it works), **MEMORY.md** (what it
knows).

## Training & memory

To edit an agent's mind, click its icon and open its settings sheet. The sheet's tabs are
**Overview · Personality · AI · Data · Files · Telegram · Discord · Slack ·
Sharing · Schedule · Usage · Advanced**.

- **Personality** — rename the agent, edit SOUL.md / AGENTS.md / MEMORY.md.
  Memory is shared: MEMORY.md is one log for everyone who talks to the agent
  (entries tagged with who said them), and anything in it may surface to
  anyone. There is no private-memory switch (removed in v2.107.0).
- **Snapshots** (on Personality) — point-in-time copies of those three files, taken
  automatically before file edits and rebuilds, or on demand (**Snapshot
  now**). Restore one to roll back its SOUL, AGENTS and MEMORY.md files — so a
  bad edit is always undoable. Its daily notes (`memory/`) and other files are
  not included; use Backups for the whole agent. (CLI: `hatchabot snapshot` / `revert`.)
- **Schedule** — the agent's scheduled tasks (CLI: `hatchabot tasks`). A
  task's result arrives as a message from the agent in your own chat with it:
  Telegram first, else Discord or Slack. An agent in no chat app writes it
  into the conversation its console opens on, so a daily reminder is there
  (with the blue dot on its icon) the next time you open it, and the agent can
  talk about it. The task runs on its own, reading the last few messages of
  that conversation; only its result is added to it. A task you asked the
  agent for in its console lands in the same place. Tasks made quiet
  (`--quiet`) post nowhere; their runs are read in the app. Needs OpenClaw
  2026.9 or newer; on an older one a task on such an agent is quiet. Remove a
  chat app and, within minutes, tasks aimed at it follow these same rules.

**📝 Chat → Memory** (its Personality tab) asks the agent to write the current
conversation's key facts into MEMORY.md now (~20s) — a checkpoint, so the
context survives a reset. The same checkpoint is offered as a checkbox when
switching an agent's AI source (and on the bulk switch-and-rebuild), because
a backend switch resets the live Telegram thread.

On stable OpenClaw 2026.9.7 or newer, typing `/new` or `/reset` saves up to
15 recent user and assistant messages in the agent's workspace as
`memory/YYYY-MM-DD-HHMM.md`. A bare `/new` or `/reset` loads today's and
yesterday's dated notes. The same hook saves an excerpt on an automatic
rollover. It runs in the background without a model call and skips incognito
chats. Existing agents get this default on their next rebuild. Hatchabot
preserves any settings you already chose for the hook and leaves disabled
internal hooks off.

These notes are workspace memory. A search that includes `memory` can find
their excerpts even when you exclude `sessions`. To stop saving new excerpts
for one agent, set `hooks.internal.entries.session-memory.enabled` to `false`
in that agent’s OpenClaw config. Rebuilds preserve that choice. An agent whose
config turns `hooks.internal.enabled` on with no named entries (open discovery,
or hook packs you installed) is left as it is, because a first named entry
would narrow that selection to a list; enable the hook there yourself, naming
the other hooks you want to keep.

**Rebuild** (the agent's Overview) replaces the container but keeps the volume —
containers are cattle, volumes are not. Only **Delete** purges, and it makes
you type the agent's name.

**When a rebuild costs the chat.** A rebuild keeps the volume, so memory,
files and members survive — but OpenClaw can still end the *conversation*
(an idle reset, or a source switch), and an agent that has forgotten this
morning's thread is the thing people fear about rebuilding. Hatchabot now
checks after every rebuild: OpenClaw marks an ended conversation by renaming
its file to `*.jsonl.reset.<time>`, so the answer is in the session files
rather than in anyone's memory. If one was reset, the agent's Overview says so —
*"Its chat started fresh 2h ago — 148 earlier messages are no longer in its
context"* — with **📥 Recover context**, which stages the old conversation into
its workspace and has it save what matters, and **Dismiss**. A later reset is
news again even if an earlier one was dismissed.

## About you: the operator profile

**⚙ Settings → You** has a box for what every one of your agents should know
about you, so you never introduce yourself twice: your name, where you live,
family, how you like to be addressed, standing preferences ("concise answers,
metric units"). Up to 8,000 characters, one per account: each person on the
machine writes their own, and an agent is told its owner's.

It is written into each agent's AGENTS.md as a managed section, **About the
operator**, with the instruction to treat it as background it already knows.
**Save & apply to all my agents** pushes it into your running agents at once,
in the background and without a rebuild (an agent busy with a rebuild, a move
or a backup gets it from that); a stopped agent gets it when it next starts.
Headings and code fences in the text are neutralised so it cannot break the
file's other managed sections. A shared template never carries it. Like
anything in an agent's instructions, whoever can talk to the agent can ask
about it, so write what you would tell its members anyway.

API: `GET /v1/operator-profile` returns `{ content, revision }`; `PUT
/v1/operator-profile` `{ content }` saves it and answers 202 with the number
of running agents it is being pushed to (`pushing`) and the new `revision`.
With `expectedRevision`, the `revision` the text was written from, it is saved
only while that is still the one there: else 409, `code: 'changed'`.

## Copying & moving

Five distinct verbs, for five intents:

- **⧉ Clone** (its Sharing tab) — duplicate the agent on this machine: a
  faithful copy, memory included (MEMORY.md, its daily notes under `memory/` and
  USER.md), with its own bot and name. CLI: `hatchabot clone`.
- **📤 Share a copy** (its Sharing tab) — export a **template** for someone else:
  a copy of its instructions (SOUL.md + AGENTS.md) and scheduled tasks — plus
  MEMORY.md if you say so (its summary notes; the daily notes never travel; the
  CLI leaves it out unless `--include-memory`) — the AI vendor preference, and a
  checklist of data sources and env-var *names* — without its bot, members or
  conversations. Read it before you send it: an agent may have written names or
  addresses into its instructions, so Share counts the email addresses and phone
  numbers the copy mentions and shows where. The recipient uses **Import**
  (next) to stand up a fresh agent with their own bot, AI source, and people.
- **Import** (New agent → *open a .hatchabot file*) — opens any `.hatchabot` file and auto-detects it: a
  full backup is restored as the *same* agent; a template becomes a *fresh*
  one. A full copy's folders of this machine are confirmed after the import,
  never given by it: its Data tab lists the ones its copy asked for, with the
  access asked, each with **Add read-only** (and **Add writable** where it
  asked to write). The same goes for a move from another Hatchabot (whose
  outcome, on the machine it left, says how many wait there) and a backup
  restored where it was made.
- **Download copy** (the agent's Advanced tab) saves a private file with the
  agent's members and memory. Both
  choices leave the agent stopped here.

  - **A copy to keep** is the default for a backup. Restore starts web-only on
    this or another Hatchabot. To connect Telegram, choose a pool bot or paste
    a new token after restoring. Archive or Delete can
    return Telegram to the pool and make Discord and Slack available to another
    agent here. A backup preserves any earlier record of a copy running elsewhere.
  - **A copy to run elsewhere** carries an eligible Telegram bot. Only the
    machine owner can export a shared house bot. The download tells you which
    channels stayed behind. Archive, Delete, Detach and Change bot leave a bot the
    copy carries out of the source pool; a house bot that stayed goes back to the
    house. Archive keeps Discord and Slack for this agent's restore alone.
    Delete forgets their tokens here. Keep the source stopped while the copy runs.
  - Use `hatchabot download <agent>` for a backup. Add `--run-elsewhere` when
    moving by file, then use `hatchabot restore <file>` on the other machine.
    API clients can pass `?purpose=keep` or `?purpose=run-elsewhere` to
    `GET /v1/agents/:id/backup`. Omitting the purpose selects a backup. The server confirms the choice in the
    `X-Hatchabot-Copy-Purpose` response header. If the CLI reports that the
    server did not confirm the choice, keep the source stopped while the copy runs elsewhere.

- **Move…** (the agent's Advanced tab, shown when more than one host exists) — relocate the agent
  to another **runner in this cluster**: it stops, its volume is copied to
  the target host, and it starts there. Same agent record, same bot, same
  members; any failure rolls it back where it was. While it moves, its icon
  shows a spinning ring.
- **Move to another Hatchabot** (the agent's Advanced tab, under *Between servers*) — send the agent to a different
  Hatchabot server entirely (registered under ⚙ Settings → Advanced → Other Hatchabot servers,
  with a token made on that server under Security → **Token for moving agents
  here** — it lets the other server move agents there, and nothing else).
  It transfers with memory, members, and Telegram identity, and is managed
  from that server's dashboard afterwards. The local copy stays STOPPED —
  never start both, they'd fight over the same bot. CLI: `hatchabot rehost`.
  It runs there on that server's ⭐ Default AI source. When that one is of
  another vendor (an API agent landing on a local model, say) and the server
  has a source of the agent's own vendor, the move stops first and offers
  **Move onto** that source instead (CLI: `--profile <id>`).

**📨 Send to someone here** (its Sharing tab) skips the file when the recipient
is on this server: pick them by email and the same secret-free template lands in
their **📥 Inbox** (header button, with a pending-count badge), where they
**Import** or **Dismiss** it. A send to an email that hasn't signed in yet waits
and binds to that account on its first sign-in. Identity mode only — on a
single-login box, Share to a file instead.

**Setup fields** make a shared template *operating*: write `{{investment_style}}`
into SOUL.md (or AGENTS.md, or the persona) and anyone importing the template is
asked to fill it — export auto-derives every hand-written placeholder as a
required field, no declaration needed. For nicer forms, declare fields in
its Personality tab → **Setup fields**: label, help text,
text/longtext/choice/multichoice/boolean, default, required. A field can
target a file placeholder or an **env var** (target `env`): the importer's
answer is masked on entry and becomes a write-only agent env credential —
so a template can ask for its API key at import instead of a manual
Environment step. The importer's
answers substitute into the seeded files before the agent boots (web renders a
form on file-import and inbox-accept; the CLI prompts). The template carries
field *definitions and defaults* only — never the author's own filled values.
Values stay editable afterwards: Personality → **Setup values** edits or
resets any answer in place (snapshot first), on imported copies AND on the
master itself (its layer seeds from the live files on first Apply). The
sections Hatchabot keeps in AGENTS.md (its data sources, Google accounts,
peers and the like) stay as the file has them when the values are applied.

**Master → child agents** (the productization pattern): on a master (an agent
with setup fields), **👪 New child** derives a copy — same training, the child's
own setup answers and credentials, its own bot, fresh memory — and each child's
icon comes after its master's, its name marked **↳**. **⬇ Push to children**
(both are on the master's Sharing tab) re-renders every child's SOUL/AGENTS from
the master's *current* files, keeping each child's own values (snapshot per
child; MEMORY.md never touched). Lineage is also recorded when you Clone, or
when a 📨 Send is accepted on the same server. Child→master distillation is
built: a child's Sharing → **💡 Propose to master** (or `POST
/v1/agents/:id/distill`) turns a lesson into a proposal the master's owner
confirms or cancels.

**Web search is on for every agent** (keyless DuckDuckGo baseline; the
config is written explicitly on every rebuild). Upgrade the whole fleet to
Brave with one **Fleet search key** (⚙ Settings → AI — Show reveals it to the machine owner; same
sharing caveats as the media key); a per-agent `BRAVE_API_KEY` env var (or
an env-target template field) overrides it with that agent's own quota.
Provider auto-detection comes from the key names.

**Testing search, and when Brave runs out.** Settings → AI → Fleet search key has
**Test search**: it checks the key, its quota and DuckDuckGo from this machine.
An agent's Advanced tab has **Test web search**: a real search through that
agent's running gateway, as its conversations search, naming who answered and
saying when an agent with a Brave key is searching through another provider.
An agent whose own searches keep failing (most of the last day's) says so on
its tile and under **Alerts**, and the search panel counts the period's failed
searches by agent; neither spends a search. When the fleet key runs out, or is about to,
Hatchabot moves running agents to DuckDuckGo with no rebuild, tells you, and
moves them back when the quota returns. It checks every 6 hours
(`HATCHABOT_SEARCH_CHECK_MS`), hourly near the limit, and as soon as the manager's
search or an agent's test fails; each check spends one query. So an agent can
meet the empty quota first: until the next check its search fails, or goes to
Gemini if it holds a Gemini key. An agent with a search key of its own stays on it.
A key you replace reaches agents at their next Rebuild, since each holds it in
its environment: until then they use DuckDuckGo, even if the old key still works,
and Settings says how many.
**Use** can be set to DuckDuckGo only.

**How much of Brave is used, and by whom.** Under the Fleet search key, **Brave
searches this month** shows what is left (Brave's own count on a plan with a
monthly cap; on a metered plan, the month's free credit against the searches
counted), where this month's pace ends, a bar per day, the agents ranked by
their Brave searches with each one's share and cost, and an estimated cost
for the month. The drawer's heading says how much is used, so it reads closed
too. Counts come from each agent's conversations about once an hour (OpenClaw
records which provider answered each search, and a repeat it answered from its
cache costs nothing), plus the Hatchabot agent's own searches and Hatchabot's
checks. The price is Brave's Search plan (November 2026: $5 per 1,000 searches,
with $5 of credit each month) until you change it there. Searches made with the
same key outside Hatchabot show only in Brave's dashboard, which has the bill.
An agent with a `BRAVE_API_KEY` of its own (Advanced → Environment) searches on its
own bill: its searches are listed as its other searches, and use none of the
fleet key's credit or cost.

Environment variables travel with a full copy: Download/Restore and
cross-cluster moves carry each var's name **and** value (the archive already
holds the bot token — guard it like a password). Shared templates still carry
names only. Rules and formats: [moving-agents.md](moving-agents.md).

## Adopting existing OpenClaw agents

If you already run hand-built OpenClaw agents, bring them in from
**New agent → "Already built one in OpenClaw? Bring it in →"**. The dialog
**discovers** every OpenClaw agent installed for this server's user (from
`~/.openclaw/openclaw.json`), annotated with its bot and whether it's already
in Hatchabot. Tick any and **Bring in selected**. For each one, adopt:

- **Hands over the bot automatically** — disables it in the OpenClaw config
  (a `.agentclaw-bak` backup is written first), restarts the gateway once for
  the whole batch, verifies the bot went quiet, then takes it over. The
  approved members ride along, so nobody re-pairs.
- **Copies the whole workspace** and **rewrites absolute paths** in files and
  crons to their in-container locations, so prompts and schedules resolve.
- **Carries scheduled tasks (crons)** from OpenClaw's gateway DB — brought in
  **disabled**, so you review them on its Schedule tab before they fire.
- **Offers to share external data folders** the workspace references —
  read-only, mounted at their **original host paths** inside the container,
  so existing references keep working.

The originals are only read and keep working until you retire them. A manual
path is under "Or point at a workspace folder manually". CLI:
`hatchabot adopt <workspace-dir> <name> [--reuse-bot] [--profile <id>]` —
`--reuse-bot` takes over the workspace's existing bot instead of spending a
new bot slot.

## Data & secrets

**The agent's Data tab** — what it can read beyond its own workspace:

- **Folders** — a host directory bind-mounted at `/data/<folder>`, read-only
  by default (kernel-enforced; credential and system paths are refused).
  Writable folders exist but are machine-owner-gated and warned: anyone who
  can message the agent can ask about — and for writable, change — those
  files. A folder shared when an OpenClaw agent was adopted is mounted at
  its **own path** instead (shown as "(same path)"), so the agent's existing
  references to it still work; paths the agent itself runs from are refused
  there ([data-sources.md](data-sources.md)). An imported, moved or restored
  agent gets none of its folders by itself: they are listed here, under
  "Its copy asked for these folders of this machine", to add one by one.
- **Git repos** — first-class: Hatchabot generates a repo-scoped **deploy
  key** (shown above the repo list the moment the repo is added, and again
  from the 🔑 Deploy key button; add it on GitHub), then clones the repo to
  `~/.openclaw/<repo>` in the agent's own home (Files → .openclaw). Read-only
  or read-write — writes are commits and pushes, never raw writes to your
  disk. Each row's button says what it does: **Make writable** / **Make
  read-only**. **×** removes a repo from the agent completely (v2.167.0): its
  copy in the agent with anything not pushed, its deploy key, and its line in
  the agent's AGENTS.md; it asks first. Delete the key on the repo's host too.
- **Test** (v2.165.0) on any row: a folder is checked on this machine (there,
  readable, writable if the agent may write); a repo is asked for its branch
  list from this machine with the source's own deploy key, so "the key is not
  on the repo yet" shows up before a Rebuild fails to clone. A folder on an
  agent that runs on a runner is reported as not mounted there: folders are
  this machine's, and since v2.165.0 cannot be added to such an agent, nor can
  an agent with folders be moved to a runner.

Details: [data-sources.md](data-sources.md). Changes apply on the next
**Rebuild**.

**The agent's Advanced tab** (its Environment section) — per-agent environment variables for the
agent's **own tools, not its AI**: when its scripts or scheduled tasks call
an outside service (a market-data API, a home-automation hub), the key they
read lands here. Most agents need none. Values are write-only — stored
encrypted, never shown again — and injected on the next Rebuild.
Provider/proxy/loader names are reserved so a variable can't shadow the
managed AI credential. Details: [agent-environment.md](agent-environment.md).

**The agent's Telegram tab** shows its bot token (tap 🔑 Show). The bot
*is* the agent's identity — reveal the token only to recycle the bot into a
future agent or move this one by hand.

## Signing in

A home install gives **each person their own account** — their own agents, AI
sources and invites — rather than one shared password (`setup-host.sh`
recommends it; an install that started with a shared password can switch in
**⚙ Settings → You → Turn on family accounts**, which is one way).

**How long a sign-in lasts.** Family accounts and the shared password keep
you signed in for 30 days on that browser; Google sign-in for 14 days
(`HATCHABOT_SESSION_DAYS`), and removing someone from
`HATCHABOT_ALLOWED_EMAILS` signs them out at once. Each address you open
Hatchabot at (its LAN IP, `localhost`, the public name) is its own browser
site with its own sign-in, so switching between them asks again. Before
v2.98.0 a Google sign-in ended with Google's own token, about an hour.

Ten wrong passwords in 15 minutes pause sign-in for that browser, and (with
family accounts) for that account; a hundred,
from anywhere, pause the shared password (or the first-run setup code) for
everyone, so guessing cannot be spread across many addresses. A correct
recovery code works even while an account is paused.

**Forgotten passwords, without a terminal:**

- **Someone in the family** — the host owner presses **Send a reset link** next
  to their name. It is a one-time link like an invitation: they choose their
  own new password, and nobody else ever learns it. Their old password keeps
  working until they use the link.
- **Anyone, including the host owner** — **Forgot password?** on the sign-in
  page sends a one-time link, valid for 15 minutes, to the Telegram account
  already proven to be theirs (linked with *That's me*, or admitted to an
  agent), through a bot they have talked to. Knowing a username is not enough
  to reset anything; you also have to be holding that person's Telegram. The
  page answers the same whether or not the account exists, so it cannot be used
  to find out who has one.
- **Anyone with their recovery code — the host owner above all.** The first
  account is shown a recovery code the moment it is created (*Copy*, *Download*,
  and *I've saved it* before the dialog lets go); anyone can make or replace
  theirs in ⚙ Settings → You. On the sign-in page, **Use a recovery code**
  takes the username, the code and a new password. It works once, signs out
  every other session, and shows the next code straight away.
- **No Telegram and no code** — the break-glass is still there, on the machine
  itself: `hatchabot accounts reset-password <username>` (it prompts for the
  new password).
- **Accounts made from the machine** — `hatchabot accounts create <username>
  --host-owner` makes the owner with no browser at hand (a machine set up by a
  script or a hosting provider); without `--host-owner` it adds another person.
  No password is set: it prints a one-time link (48 hours) where the person
  chooses their own, and an owner gets their recovery code right then.
  `--cli-token` also prints a CLI token (one day, or `--token-days N`), and
  `--json` answers for a program. Creating the first owner ends personal CLI
  tokens issued under the shared password. The output reports the count, which the owner also sees on the home screen. Open owner pairing windows close. To receive reset links, confirm your carried-over Telegram or Discord in **Settings → You**.
  The token printed by `--cli-token` belongs to the new owner. To make
  another, open **Settings → Security → Access tokens**. As with reset-password, being able to open
  the machine's database is the credential.

**Sign out on every device** (v2.104.0; the account menu) ends every session
you have, on every phone, tablet and computer, including this one, and your
command-line sign-ins too. Removing or disabling a person signs them out
everywhere at once.

**Reach it from anywhere: built, and off** (v2.114.0;
[public-access.md](public-access.md)). The machine's owner can make the
sign-in page reachable from the internet through Tailscale Funnel, so
invited people need no Tailscale app. It can only be on while every
safeguard holds: accounts or Google sign-in, a second factor (a passkey or an
authenticator app, with backup codes) for everyone with owner rights and for
everyone who signs in with a password there, "only invited people", its own
listener, a class for every route, sign-in limits, a new-device notice, and
a security record. It ships off, and has not yet been run against a real
tailnet with its owner present; that trial comes before anyone turns it on.

## Members & invites

To let someone in, tap **Invite…** in the agent's Sharing tab:

- **Invite link** — works once, expires in 48 hours; they join as a member:
  they can't change its settings here, but through chat they can use
  everything the agent can — its files, the web, connected accounts. If the
  agent's memory is shared, the join page tells them so before they accept.
- **Several apps?** The join page asks which one they'll use (Telegram,
  Slack or Discord) and gives them that app's link.
- **Already signed in here?** The join page offers **Join as …** beside
  **Join with … only**. Only **Join as …** makes the seat their account's,
  so the agent is on their home screen and web chat can be given to them;
  the app only never takes the account, so a shared computer binds nobody
  by accident. Someone with a password account who isn't signed in signs in
  first, then opens the link again. Its owner is never offered it.
- **Off your network?** Send the agent's Telegram link (or the QR code)
  instead. Copying or sharing it from the dialog holds the door open for 30
  minutes: when they message it in that time, a "wants to talk" card appears
  on the agent (only for the @handle the invite named, if it named one) and
  **Let them in** makes them a member. Nobody is let in without that tap.
- **Your Hatchabot agent** is yours alone: it takes no invites, no members
  and no knocks from anyone but you.

**Someone who already uses another of your agents never pairs twice.** Their
Telegram id is on file, so they can be added outright: the agent's **Sharing
→ Members** lists them under *"Already uses another of your agents"* with an
**Add** button — no invite link, no pairing, and they can message the agent
immediately. Redeeming an invite does the same automatically when the person
signing in is someone you already know. (This is how your own agents have
always worked for *you*: the first agent binds your Telegram, every later one
admits you at birth.)

**A window that lapses can be opened again.** The claim window is 30 minutes
on purpose — outside it the agent is deaf to anyone it does not know, which is
the point of the door. So when somebody redeems an invite and only gets round
to messaging two hours later, the answer is to hold the door open again rather
than to leave it ajar all day: their row under **Members** says *"hasn't
messaged yet"* with **Let them in again**, which opens a fresh 30 minutes (and
keeps the named @handle, if the invite had one: then it asks for none). Each
press asks for their @handle (a t.me link to them works too): give it and only
they are let in; leave it empty and whoever writes first is, as before. One
that is not a handle is asked for again, never taken as none. Hatchabot also tells you when
an invite's window closes unused, so you find out while the invite is still fresh instead
of when they complain the bot ignores them. The 30 minutes count only while the
agent is up, but how long a window waits for a stopped or rebuilding agent
depends on whom it is for. One that names its person waits for the agent, up
to a week. One that names nobody (the first person to message gets in) ends at
most an hour after it opened, time down included, so a stranger writing days
later is never let in; open a new one once the agent is up. A restart of
Hatchabot does not end a window: the next start watches it again for the time
it had left. One whose time runs out while Hatchabot is not running is not
opened again, so someone who wrote meanwhile is not let in. For an invite's
window, Hatchabot tells you so, and you let them in under **Alerts** if their
message waits there, or with **Let them in again** and ask them to write
again. A window opened with **Let them in again** just closes, with no note,
as it does when its time runs out while Hatchabot is up: if they have not got
in, press it again.

**Joining an agent that isn't running.** Someone who opens an invite while the
agent is asleep, being rebuilt or still being set up joins as usual and is
told *"It's not running right now; your first message will be let in as soon
as it is."* A sleeping agent is woken for them. Their window is the one above,
counted from when they joined: for an invite that names nobody, an hour at
most, time down included. An invite made for their @handle, or someone already
known from another of your agents, also works while you have the agent
stopped: their window waits for your next Start, up to a week, and admits only
them. An invite that names nobody is refused while the agent waits for you to
start it (stopped, or set up as far as its bot): the join page says it isn't
running and to ask you to start it, then open the invite again, and the invite
stays good. A join that waits is remembered, so a restart of Hatchabot loses
nothing; the hour, or the week, still counts from the join. Telegram keeps a
stopped bot's messages for a day and hands them over when it starts, and
OpenClaw dates each one when it reads it, not when it was sent, so the first
message in at the wake may be one written before the join. For an invite that
names nobody, used while the agent sleeps, Hatchabot asks Telegram who has
direct messages waiting for the bot before it wakes the agent: they wrote
before the join, and that window never lets them in, nor shows you their
knock as the one it waits for (you, and anyone already let in on the agent,
are not among them). That may be the person themselves, if they
wrote to the bot before opening the invite: if nobody is let in, you are told
that someone who had written first was passed over, and **Let them in again**
under Members opens a new window that passes nobody over. If Telegram cannot
be asked then, or more are waiting than it shows at once (a hundred
messages), the agent's timeline says so and the window lets in the first
message, as before. Someone who writes after the join and before the person
does still takes the seat, as with a running agent. To be sure of who gets
in, name them.

**An invite can name who it is for.** Invite… asks for their Telegram
@handle; give it, and the 30-minute window that opens admits **only** that
account — anyone else who messages the bot in the meantime is turned away and
never shown to you. Leave it blank and the window behaves as before: the first
person to message is admitted. Their t.me link works too; one that is not a
handle is asked for again, and the invite says whom it was kept for. The handle is only ever used to match the knock;
what gets stored on the allowlist is the numeric Telegram id, so a handle
changing hands later grants nobody anything.

**The door rests shut, not ajar.** An agent's bot runs in OpenClaw's
`allowlist` mode: a DM from anyone not on its list is dropped without a word.
It is only in `pairing` mode — where a stranger gets back *"access not
configured"* and a pairing code — for as long as it has to be: while a claim
window is open for somebody you invited, while nobody is on the list yet (a
brand-new agent would otherwise be unreachable), or when you have deliberately
set it to **Anyone can knock**. The policy lives in the agent's config on its
volume and the gateway re-reads it per message, so it changes live; agents
built before this are closed by the same sweep that turns strangers away,
without a rebuild.

**The door is shut to strangers.** A Telegram bot username is findable, so
anyone on Telegram can message an agent — and every one of those knocks used
to reach you as a card, and a push to your phone. An agent now admits only a
knock it is expecting:

- an **invite window** is open — a fresh agent waiting for its owner,
  somebody who has just redeemed an invite link, a Telegram invite you just
  copied, or **Let them in again** (30 minutes each). While one is open,
  anyone who messages gets a pairing reply, and the first one is let in
  unless the invite named their @handle (a copied Telegram invite only shows
  the knock; you let them in). **Let them in again** reopens only the app
  they joined with, and asks for their @handle, which you may leave empty
  (it is needed when that app is not known); or
- the sender is **someone you already know**: your own linked Telegram, or an
  active member of any agent you own — let someone into one agent and they are
  not a stranger at the next.

Anyone else is turned away silently: never a card, never a push, and the
pending request is removed from the agent rather than left to pile up. The
agent never answered them either way; this only decides whether *you* are
bothered. Per agent, its **Telegram tab → Who can reach it** switches it
back to **Anyone can knock** if you want an agent the world may ask for.

**Who can reach what, in one place.** ⚙ Settings → **Security** lists every
agent by exposure and now names its audience — *"can message it: Chris (you),
Maria"* — with anyone invited but not yet linked marked as such, since they
cannot reach it until they message the bot. An agent that a group or three or
more people can message, and that may consult other agents, says so (*"can
consult 2 other agents, whose answers its audience may see"*): a consult runs in
the other agent's main conversation, so what it answers can draw on that. Per
agent, the same people are under its Sharing tab → **Members**, with Remove.

Members show in the agent's notices (when there's more than one) and always under
its Sharing tab → **Members** — role, Telegram-link status, Remove,
and Invite… in one place. CLI: `hatchabot invite`, `pairing` (the pending
requests), `approve`, `deny`, `members`, `kick`. **`hatchabot users`** is
the view across agents: every Telegram user on any of your agents, which
agents they belong to (with their role and when they joined), and when each
was last heard from, and on which agent; someone invited who never messaged
shows as not linked. `--all` (the machine owner) widens it to every
account's agents.

**Getting a token back out.** Every row of **⚙ Settings → Messaging → Telegram → Every bot
this server has a token for** has **🔑 Show** — the second press copies. It is
the only place that can reveal the token of a *spare* in the pool, an
*orphaned* token, or a bot whose agent is archived, which is what you need
before moving bots to another machine or before `uninstall.sh --purge`
(which discards Hatchabot's copies; the bots themselves survive at
@BotFather). One bot at a time and logged — there is deliberately no "reveal
all". An agent's own bot can also be revealed from its Telegram tab.

**Changing the bot an agent answers on.** A Telegram bot's **@handle is fixed
for life** — there is no BotFather command to change it; only the *display
name* can change, and that follows the agent's name, so renaming the agent
renames the bot. For a different handle the agent has to move to a different
bot: its **Telegram tab → 🔁 Change bot…** takes a spare from the pool,
tells every member on the old bot where it went (a bot cannot message someone
who has never opened a chat with it, so that farewell is the only chance),
parks the old bot back in the pool, and rebuilds. **Remove…** on the same tab
(or `hatchabot telegram remove <agent>`) takes the bot away without a
replacement. A pool bot returns to its own pool. A pasted token is forgotten
if it cannot be saved. Every outstanding invite for that agent expires,
including web-chat invites. You can attach a bot again later. Memory, files, settings and
members all come with it — nobody pairs again — but the Telegram conversation
does not: scrollback belongs to the bot, so everyone opens the new one on an
empty screen.

## Chat apps

**Detach** takes a bot or app off an agent. People lose access on that app.
Goodbyes are best effort. A Telegram bot returns to its own pool, which may
be shared. Detaching Telegram expires every outstanding invite for that agent,
including web-chat invites. Discord bots and Slack apps go into the spare list.
Hatchabot tells you if it could not save a pasted Telegram token or park a spare.

**Chat app** is what Hatchabot calls the places an agent can be talked to:
Telegram, Discord and Slack. Not "channel" — Slack and Discord both
use that word for a *room*, so "connect a channel" would mean two things on one
screen. (The API and the code keep `channel` as the internal name; it never
reaches a person.) An agent can be in more than one at a time, and its icon
wears one mark per app.

## Telegram and Discord: one card, the same controls

Since v2.74.0 the agent's **Telegram** tab and **Discord** tab draw the same
card: what the app calls the bot, **↻ Re-check** (Telegram: does the token
still work, what is it called, and BotFather's group settings; Discord:
servers and intent), **🏷 Sync name** when the bot's name has drifted from
the agent's, whether you are linked, the warnings from the last check,
**Open**, **🔁 Change bot…** (a spare from the pool; the old one is parked and
everyone on it is told where the agent went), **Remove…**, **People on the
app** with any knocks (*Not now* / *That's me* / *Let them in*), **Group
chats** (Telegram: any group · off · one group; Discord: every server it is
in · off · one server), and **Who can reach it** — one setting for every app.
Telegram adds **Rich messages**; the token stays under the Telegram tab.
Members, invites and people you already know are under **Sharing** for every
app, and adding a known person admits them on every app the agent has that
they are known on. Settings → **Messaging** shows one of Telegram, Slack and
Discord at a time, picked from its **Show** list (the one you looked at last,
or the one a link names). The three share one layout too: a status line, *Add a bot*, and the pool in the same groups
(free / in use, yours / shared), with a re-check on every spare. What the
platforms keep different, and why, is the ledger in `docs/channel-parity.md`.

## Slack and Discord

> **Discord (v2.66.0) and Slack (v2.75.1) are offered to everyone.** Slack
> was built and tested against a fake Slack and made public on the owner's
> call, and connected to a real workspace on 2026-09-27; connecting one takes
> five minutes: under an agent's Slack tab, *Set up…* → *Open Slack with the
> manifest* (the app is filled in; press Create) → *Install to Workspace* and
> copy the bot token → *Basic Information → App-Level Tokens*, generate one
> with `connections:write` and copy it → paste both into the one box; then DM
> the app in Slack, approve your knock with *That's me*, and say hi. If it
> does not answer: the card's warnings, the Setup log, and
> `hatchabot logs <agent>` say why. A file an agent sends is capped per app
> (Telegram 50 MB, Discord 10 MB, Slack 100 MB): OpenClaw's own 5 MB cap once
> dropped a 5.2 MB PDF from a reply without a word.

An agent can also be reached on Discord (and Slack), beside or instead of
Telegram. Both connect outward from this machine, so nothing here has to be
reachable from the internet. Each agent gets its own Discord bot or Slack app,
which you make on that platform and paste into the agent's **Discord** tab →
**Set up…**. The sheet walks through it in three steps; it takes about five
minutes.

**Spare Discord bots, spare Slack apps.** Removing Discord or Slack from an
agent, deleting or archiving the agent, parks its bot (or app, with both
tokens) under ⚙ Settings → **Messaging** with its name and
servers (channels), instead of throwing the tokens away. A parked bot can
be parked ahead of time too (paste its token there; the machine owner can
share one with everyone), re-checked with Discord, or deleted. An agent's
Set up… offers a parked bot before asking for a token, so moving a bot
between agents is Remove on one and pick it on the other. An archived
agent's bot is kept for its Restore, and so is who is linked there: the
people Members lists are let in again without a new link, and one removed (or
unlinked) while it was archived is not. If a copy downloaded to run elsewhere, or its
container on another Docker, may still answer on that bot, nobody is told
it stopped answering, and no other agent can take it: it is listed as kept
for that agent's restore alone, until the agent is restored or deleted. A bot taken from
the shared pool goes back to the shared pool when removed. The first creation
of a bot, turning on its intent and adding it to a server stay manual:
Discord has no API for those.

The **Discord** tab, once connected, is the whole picture: which servers the
bot is in, **Add to a server**, **Open in Discord**, **People on Discord**
(who is linked there, and anyone knocking, with *Let them in* / *That's me*
/ *Not now* right on the card), **Group chats** with the bot's own servers
as a picker (or another server by ID), and **↻ Re-check**, which asks Discord
again from the stored token — so "not in any server yet" and "Message
Content Intent is off" clear once you have fixed them, without pasting the
token again. The Setup log records connects, removals, re-checks and
group-chat changes.

- **Slack** needs two tokens from one app: the bot token (`xoxb-`) and an
  app-level token (`xapp-`) with `connections:write`. **Copy app manifest**
  gives Slack everything else (Socket Mode, scopes, events), named for the
  agent. A free Slack workspace allows 10 apps. Slack has no API to rename an
  app, so its name is the manifest's; everything else on the card (Re-check
  with the channels it is in, Change bot, Remove, people and knocks, group
  chats: off / every channel it is in / one channel, who can reach it) is the
  same as Discord's, and so are the goodbyes, moving notes and parking.
- **Discord** needs the bot token, with **Message Content Intent** turned on.
  After connecting, **Add to a server** puts the bot in one of yours; people
  can only message it once they share a server with it.
- Hatchabot checks what you pasted with Slack or Discord before saving it,
  and says in plain words what is wrong (a token in the wrong box, a missing
  scope, the intent turned off). Tokens are stored like every other secret and
  never shown to an AI.
- **People**: if you are already linked on Discord (or Slack) on any of your
  agents, a new bot knows you from its first build. If not, send it a direct
  message and approve the request that appears on the card with **That's
  me** — a Discord bot can be seen by a whole server, so nobody is linked on
  a first message alone (unlike a brand-new Telegram bot, whose username
  only you know). Others join with an invite link, where they choose the app
  they'll use, or by messaging the bot and being let in from the "wants to
  talk" card, which says which app they came from. Removing a member takes
  them off every app; removing the app forgets everyone it had admitted.
- **Group chats** are off by default. You can let it answer in one Slack
  channel or one Discord server, by its ID; there it answers members only,
  and only when @mentioned. A room can be chosen once someone is linked — a
  room with nobody admitted would be open to everyone in it.
- **On OpenClaw 2026.8+ they are installed into the agent** as the official
  npm package (offline, from a cache the image carries) rather than linked
  from the image — that line's plugin trust model insists on it. About 70 MB
  on the agent's volume per channel it uses.
- **Needs a base image that includes them.** Images built from v1.31.0 carry
  both plugins (label `org.hatchabot.channels`); an agent on an older image
  shows "its base image can't do Slack yet".
- The Hatchabot agent can give an agent a bot or app parked under **Settings →
  Messaging**, or take it off Slack or Discord; connecting a new one is
  app-only, because it takes tokens. The Hatchabot agent itself can be on
  Discord, not on Slack yet.

Design and the verification notes: `docs/channels-slack-discord-design.md`.

## When an agent says "Your model provider needs a new login"

An agent that once ran on a machine login (the Claude Code CLI) and was later
switched to a setup token can carry, per conversation, a pin to the old CLI
runtime; OpenClaw then routes its turns through a CLI that is no longer
logged in. Hatchabot clears such pins after every rebuild, start and wake and
once at boot for the running fleet (the event trail says "N of its
conversations were still pinned to the old claude-cli runtime"). If an agent
still says it, check its trail; a rebuild re-seeds everything.

## When a container restarts on its own

A container whose OpenClaw process quits and is started again by Docker
leaves no trace where anyone looks: the container log stops, and the agent
simply comes back. Hatchabot notices the restart count going up, writes a
line in the agent's **Setup log** with the exit code ("quit cleanly (exit 0)
without saying why", "killed for memory (exit 137)") and when, and lists the
agent under Alerts with "its process quit and was started again".
Restarts that happened while Hatchabot itself was not running are not
noticed; the count in the icon's tooltip still is.

## When an agent stops answering

An agent's container can run while OpenClaw in it hangs: it answers nobody,
and nothing about the container shows it. Hatchabot asks each running agent's
gateway every two minutes. After three in a row without an answer its tile
says "Not answering since …", it is under Alerts with what to do (Stop it,
then Start it; its Logs may say why), and the Hatchabot agent sees it in its
morning check. Both go by themselves once it answers.

**Resources** shows, beside each container's memory, its **peak**
since it started and how many times it **hit its cap** (the kernel had to
reclaim; a process killed for memory is counted separately), and warns when
every container's peak at once would want more than 80% of the machine.

## Time zone

Every agent lives in this machine's time zone (or `HATCHABOT_TIMEZONE`, an
IANA name like `America/Toronto`): OpenClaw's `agents.defaults.userTimezone`,
which sets its message timestamps, dated files and what it is told the time
is, and the container's `TZ`, its shell's clock and the hour of any scheduled
task that has no zone of its own. Before 2.143.0 neither was set and agents
ran on UTC. New agents and rebuilds get both; running agents get OpenClaw's
setting within a day (a few minutes after Hatchabot restarts), and the
container's clock at their next rebuild. Until then an agent whose clock is
still on the old zone says it needs a rebuild, and why.

A task made in the app, with `hatchabot tasks … add` or by the Hatchabot
agent carries its zone and keeps it: when the household's zone changes, edit
the task. Given none, the app takes your browser's zone; the other two take
the agents', and say which. One that came with a template, or that the agent
made for itself, may have none, and follows the agent's clock. An agent given
a `TZ` of its own (Advanced → Environment) keeps it, for its tasks too.

## Memory cap: per agent, per class, or the fleet default

A container's memory cap is a ceiling, not a reservation, so one agent can
have 8 GB while the rest sit at 3 GB and nothing is wasted. The fleet default
(`HATCHABOT_AGENT_MEMORY`, 3g) covers OpenClaw's own baseline with headroom;
a **class** can carry a cap for its agents (Settings → Classes), and an
**agent** its own (its sheet → Advanced → **Memory cap**, or `hatchabot memory
<agent> 6g`). A change applies to the running container right away, no
rebuild, and sticks across rebuilds. A member may go up to the machine's
per-agent maximum (`HATCHABOT_AGENT_MEMORY_MAX`, 8g); the machine's owner
beyond it. An agent that hits its cap or has processes killed for memory
shows under Alerts with a **Give it 1 GB more** button on its sheet.

A Download copy carries the agent's own cap and swap allowance, and an
import (a restore, or a move to another Hatchabot) applies them under the
receiving machine's rules. When a member imports, a cap over that machine's
per-agent maximum gives the agent the machine's default instead, and a swap
allowance larger than the cap it would sit on is dropped. A class's cap stays
with the class and does not travel.

The agent is told its budget: `HATCHABOT_MEMORY_CAP` in its environment and a
"Memory budget" section in its AGENTS.md, refreshed when the cap changes, so
it sizes its jobs to fit (fewer workers, chunked data) instead of running
them into the kernel. OpenClaw already tells the model when a command was
killed by SIGKILL and suggests narrowing it.

## Compressed swap: room on top of the cap, kept compressed in memory

Off by default. An agent can be given a **swap allowance**: swap it may use
*on top of* its memory cap. Docker's `--memory-swap` is the total, so an agent
with a 3 GB cap and a 2 GB allowance runs with `--memory 3g --memory-swap 5g`;
with no allowance `--memory-swap` equals `--memory` and the agent cannot swap
at all (as before). The allowance comes from the agent (its sheet → Advanced →
Runtime → **Compressed swap**, or `hatchabot swap <agent> 2g|off|default`),
else its **class** (Settings → Classes), else the machine
(`HATCHABOT_AGENT_SWAP`, Settings → Hosts → Defaults → **Compressed swap per
agent**). An agent or class can say `off` against a machine that is on. It is
never more than the agent's cap (a lower cap shrinks it), and members are
bound by the same per-agent maximum as for the cap. A change applies to the
container right away (`docker update`, no rebuild, the cap and the allowance
always together) and at every create, rebuild, move, Start and wake.

**Only where the machine compresses swap.** Hatchabot gives the allowance
only on a host with zswap on in front of a swap device (with zswap's
shrinker off), or an active zram swap device. With plain disk swap, or none, or a host it cannot read (a
runner is read through a one-shot container on its own daemon; unknown means
no), agents get no swap: the setting is kept, the agent's sheet says it is
withheld and why, the log says so once, and `hatchabot doctor` names the fix.
When a host gains or loses compressed swap, Hatchabot notices within ten
minutes and updates the containers that have an allowance.

**The limits check.** Docker's record of a container's limits and the
kernel's can disagree. With docker's systemd cgroup driver (Ubuntu's
default), a zero swap limit is not written into systemd's record of the
container's scope (`systemctl show docker-<id>.scope -p MemorySwapMax` says
`infinity`), so any `systemctl daemon-reload` — a snap refresh does one —
puts the cgroup's `memory.swap.max` back to `max` while `docker inspect`
still says no swap: the agent then swaps into whatever swap the machine has,
plain disk swap included. On the Spark on 2026-10-02, 16 of 44 running
agents had drifted that way, with 2.7 GB of agent memory in the
uncompressed swap file. (A positive allowance is in systemd's record and
survives a reload; but taking one away leaves the old figure there.) Making
systemd keep a zero (`systemctl set-property --runtime docker-<id>.scope
MemorySwapMax=0`) needs root for a system scope, and the service runs as a
user, so the app checks instead: at start, every ten minutes, and for an
agent right after it starts or wakes, it reads each agent's real
`memory.max` and `memory.swap.max` (from the container's own cgroup, found
through its process: `system.slice/docker-<id>.scope` with systemd,
`docker/<id>` with cgroupfs, under the user's manager rootless; on a runner
through `docker exec` reading the container's own cgroup) and applies the
intended limits again with `docker update` where either docker or the
kernel differs. Each restoration is on the agent's setup log
(`runtime.swap_reasserted`, before and after) once per distinct drift;
`hatchabot doctor` reports the last check ("N agents' swap limits had drifted
(systemd reload) and were restored"). Lowering `memory.swap.max` does not pull
pages already in swap back in; they come back as they are used.

Turning it on, Linux, as root: `sudo scripts/enable-compressed-swap.sh`. It
says what it will do and asks first; it turns on zswap with zstd (lz4 if zstd
is missing) and the zsmalloc pool at up to 20% of memory, in front of the
existing swap file (or makes a `/swapfile` if there is none), now and at every
boot through a small unit (`hatchabot-compressed-swap.service`) — no reboot,
no boot-loader edit. It sets `vm.swappiness` only if you say yes. `--zram`
uses zram instead (on Ubuntu cloud images it needs
`linux-modules-extra-$(uname -r)`; the script says so). zram turns zswap off,
so `--zram` is refused while a disk swap is on: use zswap in front of it, or
turn the disk swap and its `/etc/fstab` line off first. A disk swap that
comes back later beside zram (its `/etc/fstab` line left in) is found at boot:
zswap is then left as it is, not turned off, and the unit's journal
(`journalctl -u hatchabot-compressed-swap`) says so and how to fix it. A
boot helper written by a release before 2.193.0 turns zswap off there all
the same until the script writes it again: `--status` says when the helper is
another release's and gives the command that writes it with the same
settings, and `--zram`, refused beside a disk swap, still brings it up to date
on a machine set up in zram mode, changing nothing else. `--status` shows the
state and the compression ratio; `--undo` puts it all back. When the check at
the end finds no compressed swap after all, the script says so and exits 1.

**What it does for an idle agent** (measured 2026-10-01 on four idle OpenClaw
gateways, and 2026-10-02 on an Ubuntu 24.04 VM with the script):

| | Ratio | First answer after being pushed out | Whole working set back |
|---|---|---|---|
| zram, zstd | 3.5–3.6:1 | 9–14 ms on a gateway (7 ms on the stand-in) | 1.3 s for 0.9 GB |
| zswap, zstd, zsmalloc | 3.1–3.6:1 (pool / per container) | 11–15 ms on a gateway (130–170 ms on the VM's Python stand-in) | 1.4–1.6 s for 1 GB |
| zram or zswap, lz4 | 2.0–2.8:1 | 6–22 ms | |
| plain disk swap (never used) | — | 150–500 ms | |

An idle gateway holds about 0.72 GB; pushed out with zstd it holds about
0.26 GB. A whole turn on a swapped-out gateway took 1–2 s longer.

The trade-offs:
- **CPU on the way out and back.** Compressing an idle gateway with zstd
  costs about 5 s of one core, once; reading it back is fast (~0.6–0.7 GB/s).
- **Slower rather than sudden.** An agent over its cap with an allowance
  slows down (its cold memory is compressed) instead of having processes
  killed; it still has a hard ceiling (cap + allowance), and the cap hits and
  the swap in use show on its sheet and in Resources.
- **Per agent, capped.** Only agents given an allowance swap; nobody can
  give one more swap than its cap.
- **Never plain disk swap.** Uncompressed disk swap is slow to come back and
  writes the agent's memory — keys included — to disk. With zswap, compressed
  pages normally stay in memory, but some do reach the swap file: pages that
  do not compress well, pages swapped while the pool is full (until it has
  drained to `accept_threshold_percent`), and the oldest pages once the pool
  is full. Hatchabot gives no swap where zswap's shrinker is on, because it
  writes cold pages to the swap file early; the script turns it off. zram
  never writes to disk: for nothing on disk at all, use `--zram`. With zswap the compressed pool counts against the
  container's own memory; with zram it is the host's memory, not the
  container's.

## Bulk actions on what you can see

Every section on the home screen — a group, or a bin of whatever **View by**
is showing (an image, a status, a Alerts bin, an activity age…) — has a
**⚡** in its header that opens Bulk actions with exactly those agents
ticked, and a **⧉** that copies their names (one per line, in the order
shown). Inside Bulk actions, the current View by's sections are also filter
chips ("Image: 2026.9.6 (4)"), next to the usual ones (all, running, stopped,
needs rebuild, needs you, each source, group, class and machine).

Choose **Detach chat app** to remove Telegram, Discord, Slack, or **All chat
apps** from the ticked agents. Review the confirmation before applying.

- A Telegram pool bot returns to its own pool, which may be the household's
  shared pool. A pasted token goes into the agent owner's pool if it can be
  saved, or is forgotten. Detaching Telegram, alone or under **All chat apps**,
  expires every outstanding invite for that agent, including web-chat invites.
- Discord bots go to the spare list under **Settings → Messaging** with their
  names and servers. Slack apps go there with their workspaces and channels.
  A shared spare stays shared. If parking fails, Hatchabot reports that it could not be saved as a spare.
- People lose access on the detached app. Goodbyes are best effort. Running
  agents stop their work and rebuild after each detach, keeping their memory.
  Stopped and sleeping agents apply the change at their next start.

Bulk actions checks each selected agent's current apps after confirmation.
It skips an agent with no matching app or a copy that moved to another machine.
Each agent counts once. A partial detach names the apps removed, those still
connected and the reason. If a detach reply is lost, Bulk actions checks the
attachments again. An unconfirmed result means it could not verify the change.
A warning says if a detached bot could not be saved.


## Groups on the home screen: drag to make one, rename in place

Drag an agent's icon onto the dashed strip under the list, **＋ Drag an icon here
to start a new group** (while you drag it sits at the foot of the screen): a
group is made around it, with its name ready to type. Any group's name can be
renamed where it stands: double-click it (or press its ✏️), type, Enter saves,
Escape puts it back. A rename carries every agent in the group and the group's
place in the order.

## The Setup log: what is it doing?

A move, an import or a restore runs on the server in the background
(v2.156.0): the agent's tile and the **Working on** line on its ⚙ sheet read
it — "Moving to Laptop runner — step 4 of 10, made on the other machine ·
2 min" — and follow it every 2 seconds; a message says how it ended, even if
it was started from the command line. You can close the page meanwhile.
See [moving-agents.md](moving-agents.md#moves-run-in-the-background--where-to-watch-one).

An agent that says *Rebuilding* or *Setting up* for a while now says which
step it is on — on its ⚙ sheet ("Working on: rebuilding the memory index — it
came up partial · 3 min ago") — and **Setup log** (also in the Checks row)
opens its whole trail: every step of a setup, rebuild or move with its time,
in plain words, newest first; failures with their reason — a setup that
fails while writing the agent's settings names the step it failed in
(`seed failed at "openclaw plugins enable discord": …`), followed by what
that step printed. Moving onto a new
OpenClaw line is the slow case: its migrations run and the memory index is
rebuilt, minutes on an agent with a long history. **Logs**, beside it, is the
other half — the agent's own output. CLI: `hatchabot events <agent> [-n 40]`.
The management agent reads the same trail (`list_events`), so "what is the
advisor agent doing?" works in its chat too.

## Files: browse and download from an agent

An agent's ⚙ sheet has a **Files** tab (owner only): its home folder as a
table — name, size, when it changed — folders to open, a ⬇ on every file, and
**⬇ .tar.gz** for any folder (or the whole folder you are in). The column
headings sort the list (by name, size or when changed; folders stay first;
remembered on this device, v2.165.0). A text file or an image opens **in the
tab itself**, with **← Back** to the folder, **Open in a tab** and ⬇ — a new
browser tab had no obvious way back on a phone. Sound, video and PDF still
open in a new tab — served sandboxed, so a page an agent wrote cannot act as
the app. **⬆
Upload…** (or drop files on the list) puts files from your computer into the
folder you are in; it asks before replacing one. Uploads may go anywhere in
the home except OpenClaw's own state under `.openclaw` — the agent's
workspace inside it is the natural place for something you want it to read.
CLI: `hatchabot put <agent> <file> [dir] [--overwrite]`. **Workspace**
jumps to where the agent writes (`.openclaw/agents/<slug>/agent`); its memory
lives under `.openclaw` too, and anything it made elsewhere is under its home.
Read-only, and it works while the agent is stopped or archived: the files are
read from the agent's volume by a throwaway read-only container, never
through the agent itself. A path can only point inside the agent's home (it is
cleaned before any shell sees it and resolved again inside, so a link out
of the home is refused), and a download above `HATCHABOT_FILE_MAX_MB` (512)
is refused before a byte moves. Members never see the tab — the home holds
the agent's config, tokens included, the same as an export. CLI:
`hatchabot files <agent> [path]`, `hatchabot get <agent> <path> [-o file]` (a
folder arrives as `.tar.gz`).

## The base image

Every agent runs the same base image: OpenClaw, the Claude CLI, Python, a
C/C++ toolchain (`gcc`, `g++`, `make` — so `pip install` with a C extension,
native npm modules and "build this" work without asking), the PDF and OCR
tools, the messaging plugins, and the usual shell tools — including `ping`
and `dig`, so "can it reach that?" needs nothing extra.

Need something else in it? Ask your Hatchabot agent: *"build a base candidate
with tcpdump"*. It comes back as a card naming the packages; confirming builds
a **candidate** with its own tag (`2026.9.6-plus-tcpdump`). Nothing changes
for any agent until you try it on one from Settings → Advanced → Runtime images and then
promote it. At most eight packages, apt names only, and an image with extras is
never built as the fleet default directly.

For one agent's own libraries — a Python stack, a CLI only it needs — a
**derived image** is still the lighter answer: it layers on the base and only
the agents you pin to it carry the weight.

Before a candidate goes near a real agent, the host can run the **candidate
gate** — `scripts/candidate-gate.sh <tag>` — which builds a throwaway agent
on it and checks everything Hatchabot relies on in OpenClaw (config accepted,
memory search indexes and answers, the CLI's JSON, the files it reads, the
console loaded through the proxy as a browser would, one model turn, and one
practice turn, whose transcript must be where Practice reads it and counted
once before Practice may run on that OpenClaw; every plugin Hatchabot relies
on still on the agent, and one web search through its running gateway
answered by the provider it was built for), then deletes the agent. See
docs/releasing.md. `hatchabot console <agent> --check`
runs the console check alone on any agent.

**Without its own memory search engine.** `hatchabot upgrade-image --no-engine`
(or `EMBED_ENGINE=none` for the script) builds the image without the baked
memory search engine — about 390 MB lighter, tagged `-lite` (`-lite-plus-…` with
extra packages) — and every agent on it uses the machine's **shared memory
search service** (below) whatever its own switch says; the switch follows. It
needs that service running, so the build is refused while it is off, and an
agent built onto such an image while the service is unavailable fails with the
reason rather than running without memory search. Images for OpenClaw **2026.8
and later** are always built this way: their plugin no longer carries an engine
to bake. The Runtime images list says "shared memory search only" for such an
image, and `hatchabot runtime` says when the newest version needs the service.

**Settings → Advanced → Runtime images** lists every image on the machine as one
table — tag, what it is (fleet default, candidate, older build, derived), what
it carries ("with Slack and Discord · plus traceroute"), what uses it, and its
actions. **🧪** (*Try it on one agent…*) opens a picker: filter by name or group,
tick as many agents as you like, and **Pin & rebuild _n_** pins each and queues
the rebuilds of the running ones (memory kept, six at a time). A stopped or
sleeping one stays so and moves onto the image when it next starts; so does one
whose trial you discard with ✕ while it is stopped. An agent's own pin lives in
its sheet's Advanced tab, under Runtime (Image), as a dropdown of every image
with a line saying what each one is, and **Fleet default** at the top to put it
back. **Pin & rebuild** does both at once — the agent moves onto the image right
away, memory kept (a stopped one moves when it starts).

## Chat on the web

People you trust can talk to one of your agents from Hatchabot's own page, with no chat app needed.

**Someone already on this Hatchabot.** Open the agent → **Sharing**, and in **Members** pick them from **Share with someone on this Hatchabot…**, then **Share**. No link: the agent is on their home screen straight away. Each person in the list says **Google** or **password**: a Google sign-in and a password account are two separate accounts, even when the password account's username is the same email, so pick the one they sign in with. Your machine's owner sees everyone who signs in here; anyone else sees the machine's owner, the people they have swapped agents with and the people already in one of their agents, not the whole household. Someone who already has it isn't listed.

**Someone new: a link.** Open the agent → **Sharing** → **Invite…** → **Make a web chat link** and send it to them. It works once and expires in 48 hours. When they open it they give their name and join:

- as whoever that browser is signed in as here already (**Join as …**);
- or by signing in: with Google on a Google sign-in install (if you limit who may sign in, `HATCHABOT_ALLOWED_EMAILS`, add their address first), and with the username and password you made for them (⚙ Settings → You) wherever this Hatchabot has password accounts, a Google install with `HATCHABOT_LOCAL_ACCOUNTS=1` included.

They are in straight away: no pairing, no waiting window. Someone who already talks to the agent in a chat app and signs in here can also be given web chat from the Members list (**Allow web chat…**). A member who joined without signing in has no way to reach this page as themselves, so send them a web chat invite instead. An install with one shared password has no accounts, so it doesn't offer web chat. The invite page has the app's look and follows its light or dark setting.

**What they can do.** They open Hatchabot, tap the agent and press **💬 Chat**. On an agent rebuilt with this release that opens **OpenClaw's own chat** — the same console you use, in a window over the app — cut down to them: only the conversations they started are listed or can be opened, and the owner's pages (Automations, Systems, Plugins, settings, logs, the list of people) answer "not available to guests of this agent". They can start more conversations of their own, attach files, and see the agent work (tool calls, answers streaming in). On an agent not rebuilt yet — or on a plain `http://` address, where the console can't run — they get Hatchabot's simpler chat instead, with a line saying why. Either way each person's conversations are their own. The agent's memory is shared, just as it is for chat-app members: what they tell it may be remembered and used with the others. A sleeping agent wakes when they write. In the simpler chat the agent is told who is writing ("[Sam via the web app]") and they can send up to `HATCHABOT_WEB_CHAT_PER_HOUR` messages an hour (60 by default), one at a time; in OpenClaw's chat the agent sees them by name (the one they joined with) and OpenClaw's own queueing applies.

When the first family account takes ownership of an agent with a token-mode console, its home card and Overview show a gateway-token notice. Anyone who saved the old token and can reach that gateway can still use it until Rebuild. Choose **Rebuild** on Overview to issue a new token. Older installations can show “may predate” when their records cannot date the token. After Rebuild issues the new token, the notice says verification is pending until the gateway accepts it and the configuration it will load at its next start matches. Reopen the console from the agent’s page.

**How the console knows who is who.** OpenClaw tells people apart by a name a trusted proxy gives it. For each rebuilt agent Hatchabot's console proxy is that proxy: it names you and each guest to the agent's gateway (an unguessable name derived from the agent's own secret — never anything the browser sent), and the gateway admits only those names. Your name has the owner role (every conversation, full rights, as before); everyone else's is a guest (their own conversations only, no admin rights, this agent only). A guest's connection is also read by the proxy: requests a chat doesn't need (the log, the audit trail, the settings, tools called directly, messages to other chats) are refused before they reach the agent, and other people are taken out of what comes back (who is online, recent conversations). You, the owner, see everyone's conversations in your console, named after the member.

**Their rights: a member's, exactly like a Telegram member.** They can chat and ask it to use its tools, but not schedule tasks or change its settings. OpenClaw runs a guest's message as a non-owner turn, the same as a message from a Telegram member: the owner-only tools (scheduling — `automations`, formerly `cron` — the `gateway` settings tool, plugins, other sessions, paired devices) and the owner-only commands (`/reset`, `/new`, `/config set`) aren't available to them. In the simpler chat Hatchabot sends the turn with a gateway connection that has no admin rights, and checks the agent's gateway confirms that before the message goes; if it can't, the guest is told the agent needs a rebuild and the message isn't sent. It never falls back to your rights. Like a chat-app member, a guest can still ask it to use its everyday tools (search, files, running commands in its own container) — and with those, anything in the agent's container is within reach of a determined guest, other conversations included. The per-person views keep honest people's conversations apart; they are not a wall against someone you don't trust. Web chat is for people you trust. You, the agent's owner, keep your own rights when you use web chat on your agent.

**They need to reach this machine.** Web chat is this Hatchabot's own page, so the person must be able to open it: on your Tailscale network, or however you reach Hatchabot from other devices. Chat-app members don't need that.

**Turning it off.** In the Members list, **Turn off web chat** stops it and leaves their chat-app access alone. **Remove** ends both. Either closes a console they have open at once, and their name is taken off the agent's gateway. Owners can't give themselves web chat; they always have the console.

**Rolling out.** An agent gets OpenClaw's chat for guests at its next rebuild on OpenClaw 2026.9 or later (not the management agent). Until then its owner's console works exactly as before and its guests use the simpler chat. `HATCHABOT_CONSOLE_IDENTITY=off` in `.env` turns it off again at the next rebuild of each agent. Before going back to a Hatchabot release older than this one, rebuild the agents with that switch off first — an older release does not clear the gateway's trusted-proxy setting, and its console proxy is then refused (`openclaw config unset gateway.trustedProxies` inside the agent's container fixes one that was missed).

## The settings file (.env)

`.env` lists every setting Hatchabot has, in groups (Basics, Sign-in, Data
and backups, Limits, Agents, Usage, Memory search service, Docker and
runtime, the Hatchabot agent, Managed installs, Timeouts), each with a line
saying what it does. A setting you set is a plain `NAME=value` line; every
other one is `# NAME=default` — remove the `#`, change the value, restart.
Hatchabot puts the file in order every time it starts (and the installer on
a fresh install): your values stay exactly as written, a commented example
or note you wrote stays, and lines it doesn't know (`DOCKER_HOST`, old
`AGENTCLAW_*` names) move to *Other settings* unchanged. It refuses to write
if any value in force would change, and keeps the previous file as
`.env.bak-<time>` (the newest three). By hand: `npm run env:sync`.
`.env.example` is the same file for an empty install. The list lives in
`src/config/envCatalog.ts`; a test fails when the code reads a setting that
isn't in it.

## Defaults for this machine

Settings → Hosts → **Defaults for this machine** holds what every agent here
gets unless it says otherwise: *Put idle agents to sleep after* (36h, 90m,
2d, or off), *Memory per agent* (the default cap), *Memory for the memory
search service*, and *Files an agent may send or receive* on Telegram (up to
50 MB), Discord (sends only; 10 MB on a server without boosts, up to 500) and
Slack (100 MB, up to 1000). The app writes each to `.env` and applies it at
once, no rebuild, on every agent this Hatchabot runs (runners included). The
memory search service's memory is the exception on a runner: this machine's
service restarts at once, and a runner's takes it at its next health check
that finds it idle, usually within about 5 minutes. At startup, any agent whose OpenClaw config lacks the ceiling for one of its apps
gets it. Only the machine's owner sees the box. An agent overrides two of them
on its Advanced tab: *Sleep when idle* and *Files it may send or receive*.

## An agent's own browser

Off by default. Switched on for one agent (Advanced → Browser, or
`hatchabot browser "<agent>" on`), it gets a Chromium of its own for
OpenClaw's browser tool: it can open pages, click and fill in forms, in a
container beside it that holds none of its files. For sites it has to use,
not for looking things up: browsing is expensive in tokens.
[browser.md](browser.md).

**Sign in to a site** (Advanced → Browser → Sign in to a site…) shows you
its browser live: you click and type in it yourself, on a computer or a
phone, to sign it in, type a two-step code or get past a CAPTCHA; then the
agent carries on, signed in until it restarts. The owner only, over an
encrypted connection only; the page's input becomes the browser's commands
from a fixed list that reads no cookies and runs no script; nothing typed
is stored. [browser.md](browser.md#sign-in-to-a-site).

**Keep its logins** (beside it, off by default) keeps those sign-ins on
this machine through restarts, sleeps and rebuilds, until you forget them.
Before it goes on, the app names everyone who can steer the agent, since
each of them could ask it to act as you there. **Forget logins** starts its
browser again, signed in nowhere. Never in a backup, a download, a template
or a clone. [browser.md](browser.md#keep-its-logins).

## The memory search service

Every runtime image since 2026.9.6 carries no embedding engine of its own:
the machine runs **one memory search service** (a llama.cpp embedder behind a
small door) that every agent uses for its memory index. Each agent gets its
own key, minted at build time and retired when the agent is archived or
deleted; a rebuild's new key joins the old one until the build is accepted,
so a failed rebuild never locks the running container out. The machine's
owner turns the service on and off under **Settings → Hosts**; a Stop is
final — the health loop, a restart and any owner's rebuild respect it — and
the owner's own first agent turns an untouched service on. A deploy of
Hatchabot does not pause it: the door is kept when its configuration is
unchanged. A neighbouring Hatchabot on the same machine (a shared host) can
use it with a **guest key**: `hatchabot embedder guest-add <name>` prints the
three lines for its `.env`, `guest-rm` revokes the key within seconds.

## Shared hosts (rootless Docker)

Hatchabot runs unchanged under a rootless Docker daemon, one Linux user per
tenant on one machine: see [docs/shared-host.md](shared-host.md) for the
recipe (host loopback on, the 10.0.2.2 host alias, the per-user firewall
rule that keeps tenants apart, memory limits). Two rules follow from every
container of a rootless daemon reaching Hatchabot from 127.0.0.1: loopback is
not "this machine" there (the first account needs the setup code, and a
forwarded-for header is read only on the listener for `tailscale serve`, and
there only from another user's program: a container reaches that port
through its tenant's own user and is counted as itself, while another
tenant's processes are kept off it by the tenant's firewall rule; `HATCHABOT_CONTAINERS_ON_LOOPBACK=1`
says so explicitly, and it is detected at boot), and the manager's doorman
opens every connection to the door with its own per-build key, so a
manager's key alone opens nothing from another container.

## Fleet operations

**When a machine is down** (a laptop runner asleep or offline; since
v2.123.0): before any call to another machine, Hatchabot makes a quick TCP
connect to its ssh (or tcp) port — 2.5 seconds at most, the answer kept 15
seconds when it is there and 30 when it is not. A machine that does not
answer is skipped at once: its agents' tiles say "Its machine isn't
answering", Resources lists it with that line instead of waiting, its
agents' panels (health, usage, logs, files, tasks) say so instead of hanging,
and the background passes move on. It is never read as "the container is
gone": a call skipped this way answers like a timeout, so no agent is marked
failed. When it comes back, the next probe lets calls through.

**When a machine is gone for good** (a laptop that died or was sold): Delete
on its agent says that the machine does not answer and what stays on it, and
goes on without it once you confirm that the machine, by its name, is gone
(`hatchabot delete <agent> --machine-gone "<machine>"`). Its bot goes to no
other agent, as the container left there would answer on it if the machine
came back. Then remove the machine under Settings → Hosts.

**When Docker is not running** on a machine that is up (Docker Desktop not
started after a restart, say), its agents' tiles say "Docker on this machine
isn't answering" (or name the runner), and one line under **Alerts** says to
start Docker. Nothing is wrong with the agents: those that ran come back by
themselves once Docker does.

**Usage** (its own header button) is one page for all your agents. It answers
at once and wakes nothing: what it shows comes from the samples Hatchabot takes
every ten minutes (each agent's tokens summed call by call from its own
transcripts: input, output, cache reads and cache writes), not from reading
each container, so a stopped agent counts for what it used while it ran. From
the top:

- **Recommended**: what to change, in one list. See
  [Recommended](#recommended-one-list-of-cost-advice).
- **What went wrong**, each line only when there is something to say: the
  week's earlier spike warnings (below; ✕ clears one, **Clear all** every one,
  and a new spike shows again); the requests that did not go through ("⛔ Last
  24 hours: 12 refused (rate limits) · 1 failed — Stock Watcher 9 · …"); and
  the practice runs counted in the figures.
- **Context now**: how big each agent's conversation is, and its cap. See
  *Context now*, above.
- **At API prices**: what your agents cost at API list prices, with a link to
  the price list. An **agent picker** (*All agents*, or any you tick; it closes
  on Done, a click elsewhere, or Escape) and the range (1, 3, 6, 9 or 12 hours,
  1 day, 1 week or 1 month, exact to the minute), both remembered per browser.
  Then two **pies** with the total in the middle: what it went on (cache
  writes, cache reads, output, new input; on a long conversation cache writes
  are usually two thirds) and **by model** (the top seven, the rest as
  "others"; each model keeps its colour from one view to the next). Under them
  the chart: what each slice cost as a stacked bar, on the left axis, and the
  tokens behind it as a line, on the right one, with a month at that pace
  below. The bars are hourly up to a day, every 3 hours over a week and daily
  over a month; a slice's tooltip gives its parts. A slice in which calls were
  refused is shaded, with the count in its tip and the total in the key (for
  the agents charted; another account's refusals never show here).
- **Saved by cheaper models**: each switch to a cheaper model still saving this
  month (agent, old → new model, since when, this month on the new model, what
  the same use would have cost on the old one, and the saving), with the total
  in its heading.

An agent's own **Usage** tab has the same pies and chart for that agent alone.
They come from the sampler's hour buckets (`GET /v1/usage/spend?range=1h|3h|6h|9h|12h|day|week|month[&agent=id]`,
agentCosts.ts `spendSeries`), at the same prices as the badges, each agent at its
own measured mix (cache reads, usually most of the tokens, cost a tenth of
input). Plan use carries a `*` and one footnote, "Claude plan use priced at API
rates — not money you pay". A trailing `+`, or **No price**, means tokens on a
model with no known price are left out of the dollars; a line names the model.

On the CLI, `hatchabot usage` (no agent name) prints the running agents ranked
by their lifetime tokens, with a cost: only agents on an API key have one there
(the others say "incl." or "local"), and where only a token total is known it is
a *range* (low = every token as fresh input, an estimate rather than a floor, as
cached input costs less; high = every token as output). `hatchabot usage
<agent>` shows one agent's breakdown by model. Lifetime totals (that table, and
the "in all" of an agent's own usage) are billed by the source each agent runs
now: the history to split them by source is not kept, so one whose container ran
on an earlier source is marked as including that time (a `*` in the table). An
agent moved here from another Hatchabot, or restored from a download, is marked
too when its transcripts include time on a source other than the one it lands
on: the download names the source it ran on there, and an earlier one (since
v2.193.0; an older download carries no such mark, so its copy is not marked).

**Spike warnings.** (Since v2.158.0 a spike of the last day is a line under
Alerts and a Recommended item; the box on Usage keeps the earlier ones, and a
spike on an agent whose loop was told today is not messaged again.) After each usage pass Hatchabot compares every agent's
last 24 hours with its usual day (the average of the measured days before,
over the last week). At 3× usual and at least 20M tokens — or 100M for an
agent with under 3 measured days — it sends you one Telegram message (from
your Hatchabot agent's bot, else the busy agent's) naming the agent, the
amount, the multiple and the busiest hour; at most one per agent a day.
Recent warnings show at the top of Usage and on the agent's Usage.
Settings: `HATCHABOT_USAGE_ALERT_RATIO` (3), `HATCHABOT_USAGE_ALERT_MIN_TOKENS`
(20000000), `HATCHABOT_USAGE_ALERT_NEW_TOKENS` (100000000).

**View by → Source / Model** on the home screen answers "who runs on what": the
agents under the AI source each is set to, or under the model each runs. Each
icon's tooltip names its model, and its sheet's AI tab its source.

Per-agent, the sheet's **Usage** tab (and Overview → Checks → 💲 Usage) shows lifetime tokens and calls,
the last 24 hours, the conversation's size now — each call re-sends it — the
split between new input, cache reads, cache writes and output, calls per model.
Overview → **Checks** has **❤️ Check health** (checks its gateway
and chat connection, and when its AI source last answered) and **Logs**.

**⚙ Settings → Hosts** manages the machines this cluster runs agents on
("this machine" is the built-in runner) — the household way to add a
machine: one control plane, optional runners. A separate Hatchabot server, and
building your own runtime images, are under **⚙ Settings → Advanced** (three
folded parts: Other Hatchabot servers, Runtime images, Derived images); a
household needs none of it. Adding a runner is a guided three-step
flow: enable SSH + Docker on the runner, paste one command there (it
authorizes this server's dedicated key and fixes PATH quirks), then enter
`ssh://user@host` — the SSH key, its config, and host-key acceptance are
handled automatically, and if the runtime image is missing an **Install
image** button copies it over. Details and troubleshooting:
[runner-setup.md](runner-setup.md). Day to day: **Check** a runner's
reachability, **Drain** it (stop every running agent, to take it out of
service), then Move the stragglers off and **Remove** it.

Two multi-machine shapes exist and compose: a **Cluster** is one control
plane placing agents across runner hosts (one dashboard, Move between
runners); a **Mesh** is independent Hatchabot servers peered as **Cluster
servers**, with "Move to another Hatchabot" carrying agents between them. See
[topologies.md](topologies.md), and [deploy-gce.md](deploy-gce.md) for
running a node on a cloud VM.

Agents know where they run: ask one in Telegram which machine it's on and it
can check — its container hostname is `<agent>.<host>` and
`HATCHABOT_HOST_NAME` carries the host's name, both refreshed on every
rebuild and Move.

## Curated skills

Open an agent's **Advanced → Skills** to choose reusable instructions for that
agent. The library includes Google Workspace, web research, browser tasks,
writing review, project planning, Jira, and image generation. Each card explains its purpose and what
it needs. Only the agent's owner can change the selection; the management agent
keeps its own fixed instructions.

**Save selection**, then rebuild the agent, or leave the change for its next
start. A stopped agent stays stopped. The library distinguishes saved choices
from those applied at the last build. Start a new conversation after applying a
change. Google Workspace needs an attached Google account; browser tasks need
the agent's browser enabled separately; research uses the available web tools.

**Check availability** explicitly reads the running agent's skill inventory.
It shows whether instructions are available, disabled, blocked by policy,
missing requirements, or absent. The check also reports whether Google has an
account configured and whether the runtime's browser setting is enabled, with
links to Connections and Browser settings. It never starts a stopped agent.
Results are discarded when the agent, account, or relevant settings change.

Availability is not a successful task test. Google sign-in and service scopes,
browser operation and site logins, and external services are not exercised.
Web-tool access depends on the conversation and is explicitly left unchecked.
An unreadable result is unknown, not a claim that a skill is missing. The app
does not return account identities, private requirement names, file paths, or
raw runtime errors from this check.

Rebuilds create skill files only when absent. Your edits survive rebuilds, and
disabling a skill keeps its files. The switch also controls a customized skill
with the same name. Disabling instructions **does not revoke tools, browser
access, or connected accounts**: use their settings to remove access. An agent
that has never saved library choices keeps its original Google Workspace seed
and any manually configured OpenClaw skill switches.

Selections travel through clones, shared templates, full downloads/imports,
and host moves. Templates carry only the reviewed catalog choices, not your
custom skill files or credentials. Full downloads retain workspace files as
before. Selecting an entry does not install extra binaries or configure keys.

**Preview, update and try** shows catalog instructions, the actual installed
file, and a text comparison. Version metadata distinguishes an untouched older
version from customized or untracked instructions. An ordinary update refuses
customizations; **Replace with catalog** requires confirmation and retains the
current file. **Restore previous instructions** rolls back the last change.
Up to five previous copies remain on the agent's volume. A stale preview refuses
the write. Start a new conversation after changing instructions. File changes
do not change the saved skill selection.

**Run practice task** makes one explicitly requested AI run using the installed
instructions and invented sample material in a temporary workspace. Its tools
can read that workspace only. It reports observed instruction/sample reads and
the answer, with usage and cost when the runtime reports them. The model run has
a 60-second deadline and a 512-output-token setting per response; those are not
a guaranteed dollar cap. Metered AI charges apply, and each agent has a two-minute
interval between attempts. What a practice spends counts as the agent's own
calls do: toward its budget and its spike warnings, as its source's tokens and
requests (a Claude plan's too), in the model scorecard's calls and month, and in
its Usage, where it shows as "practice". A practice call is not a success or a
refusal in a source's status, and its refused calls are not counted. It counts
once: the practice's transcript stays in its own temporary folder, which the
usage sampler never reads, and Practice records what it spent before the folder
goes. A run stopped at its time limit counts what it had spent by then, but if
the machine stops answering before the run reports back, what it spent cannot be
read and is not counted. Practice waits while the
agent is paused by its budget, and from the moment a budget that pauses it (its
own, or this Hatchabot's) is reached, before the pause is made. Unsupported runtimes or model harnesses report that
limitation. A practice result does not prove Google, Jira, browser or image-provider
access. For photos and paintings, **Check availability** asks the running
gateway for configured image providers, without generating an image. A shared
Gemini key can be configured by the machine owner under **Settings → AI
→ Voice & media**, then applied with Rebuild; the chat model can remain Claude.
Code-created diagrams and SVG need no image-provider key. See [Skills setup and examples](skills.md).

The managed Installing tools section of the agent's instructions now explains
skill discovery and tool calls under Code Mode, including the difference
between a command-line program and a catalog tool, and how to wait for a command
that is still running. Normal instruction synchronization refreshes that section
without rewriting customized skill files. Protocol tests use the pinned runtime
with scripted calls; ordinary-model acceptance is a separate live test.

## Google connections (Gmail, Drive, Calendar, …)

Advanced agents can connect to Google Workspace via the bundled `gog` CLI
(selected by default in the skills library). Setup happens **in the Telegram chat**:
ask the agent to connect an account and it walks the owner through Google's
consent flow (`--remote` paste-back — no browser needed on the server).
**Multiple accounts per agent are supported**: auth each one in chat
(`board@`, `treasurer@`, …) and every gog command selects its identity with
`-a <email>` — tell the agent which account serves which duty and it records
that in its playbook.
Credentials land on the agent's own volume (`GOG_HOME`), so they refresh in
place and travel with Move, backups, and Download — while Share templates
never include them. Recommend a **purpose-bound Google account** (scoped to
the agent's job) and minimal services: everyone who can message the agent
can act as the connected account. Design and phases:
[connections-design.md](connections-design.md).

**What the agent is told:** its `AGENTS.md` has a **Google accounts** section
naming each attached account, what it reaches, and how to run `gog`. It is
rewritten when you attach or detach an account and at every start and rebuild, and
it stays out of templates you share.
After a restore or a move it names the accounts the agent came with, attached
there again or not ([moving-agents.md](moving-agents.md) says when they are).

**No send:** ticked by default when you attach an account to an agent. It
switches sending off in the agent's mail tool for that account; it is not a
Google permission, and an agent set on it could switch it back. The agent's
**Access** says "sending is switched off in its mail tool" once it is in place in
the agent, and until then that it is not in place yet. Hatchabot switches it off
again at every start and every ten minutes while the agent runs, and **Verify now**
says when the agent has switched it on. It stops mail, forwards, automatic
replies and sending a draft; the agent can still write one. An invitation to a
calendar event or the notice of a shared file, which Google mails itself, still
goes out, to people outside the household too. To allow sending, disconnect the
account from the agent and attach it again with the box cleared.

**Testing an agent's Gmail:** on the agent's Data tab, under Connections, **Test
Gmail** beside an account checks its sign-in with Google and asks Gmail for the
inbox's counts, from inside the agent. It reads no mail and sends nothing, so it
says nothing about sending. A failure says why and what mends it. The agent has
to be running.

**Connecting from the app** (⚙ Settings → Connections): the consent must come
back to the same browser that pressed Connect, so a link forwarded to someone
else cannot put their account in your vault. With `HATCHABOT_PUBLIC_URL` set,
Google returns you to that address: open Hatchabot there to connect (the app
says so if you are on another). A connection attached or detached while its
agent is stopped or asleep takes effect when it starts or wakes; deleting one
revokes it at Google unless another account here holds the same Google
account.

## What can my agent reach?

Open an agent, **Sharing** tab, **Access** row. It lists what Hatchabot gave
the agent, grouped: Google accounts, chat bots, folders and repos (with their
deploy keys), environment variables (names only — never values), its AI
source, the agents it may consult, and the people who can talk to it. Each
line has a mark and the time it was last looked at:

- **✓** — found inside the running agent, as intended (or, for something
  removed, verified gone).
- **⚠** — a mismatch: something it should no longer have is still there (an
  account you detached, a bot it was moved off, a variable you deleted before
  the rebuild), the bot token running is not the one Hatchabot holds, a
  removal has waited more than a day, or something it should have was not
  found (often: it applies at the next rebuild).
- **?** — not checked yet, or not Hatchabot's to check.

**Verify now** looks inside the running agent and changes nothing: it asks
`gog` which Google accounts it holds, reads which bots its OpenClaw settings
name (the token is compared by a fingerprint worked out inside the agent —
it never leaves), checks that its folders, repos and keys are where Hatchabot
put them, which variable names are set, and which chat ids it lets in. The
same look happens after every start, wake and rebuild. A stopped or asleep
agent, or one on a runner that is asleep, cannot be looked into: it says so,
and the last results stay with their times.

Anything it should no longer have (or a removal still pending after a day)
also shows under **Alerts**. **⚙ Settings → Security → What your agents can
reach** shows every agent at once, the ones with a problem first.

**What it does not check.** Hatchabot only knows what it set up. Keys,
passwords or accounts the agent saved for itself — pasted into a chat and
written to its files, logged into with its own browser, kept in an app's own
settings — are not checked, and the page says so. When the agent has added a
Google account to `gog` itself, or OpenClaw lets in people who are not your
members (approved in its own console), the list shows them marked **not
managed**: Hatchabot sees them but did not put them there, and does not
remove them. Ask the agent, or look in its Files, if you need to be sure.

## Backups & recovery

Three layers, smallest to largest:

- **Snapshots** — the three definition files, per agent, before every edit
  (the agent's Personality tab).
- **Backups** — nightly, server-side, machine-wide: every agent volume plus
  the control-plane database and secret key, written to dated sets on disk
  (`backup-volumes.sh`, installed as a timer by setup). **⚙ Settings →
  Backups** lists the sets, warns when one is missing its registry or
  decryption key, and offers **Back up now** and per-set delete. Each
  backed-up volume shows a **Restore** button that replaces that agent's
  **entire volume** from the chosen set — you type the agent's name to
  confirm, a safety copy guards against a broken archive. The API serves
  only metadata, never the backup files themselves. An agent is not stopped
  for it: its databases are copied by SQLite itself, whole while it writes.
  Agents on a **runner** are in the set too (since v2.133.0): their volumes
  are copied over the runner's connection, read-only. A runner that is asleep
  or offline is skipped that night — the set still counts as complete, and
  the manager's tile names the agents left out. Clearing that alert holds
  until a different agent is left out.
- **Download copy** — a portable single-file copy you keep off the machine.

Full-machine restore steps and the restore drill are in the README's
Operations section.

## AI sources

**⚙ Settings → AI** holds the credentials agents run on. Kinds:

- **API key** — Anthropic, OpenAI or Google Gemini; stored encrypted, injected at
  boot, runs on any host including cloud.
- **Claude Pro/Max subscription** — a **setup-token** (`claude setup-token`,
  stored encrypted and injected as an OAuth token — runs on runners too).
  Anthropic's terms for Claude Code keep a plan's sign-in for ordinary use of
  its own apps and ask other software to use an API key, so an API key is the
  dependable choice; a Max or Ultra plan's monthly API credits come as one
  (docs/why-hatchabot.md). The
  older **machine login** flavour (this box's `~/.claude` mounted in place) can
  no longer be created since v2.39.0 unless `HATCHABOT_ALLOW_MACHINE_LOGIN=1`;
  existing ones keep working.
- **Local model server** (Ollama) — no credential anywhere; model calls never
  leave the machine (the agent still uses the internet for search and tools). Point it at the docker bridge address, not localhost.

**The list is in the order you put it in.** ▲▼ on each source moves it, and
that order is what every list of sources shows — the create form, an agent's
AI tab, a class. A local model that is rarely the right answer belongs at the
bottom instead of being the first thing offered; making a source the **⭐
Default** lifts it to the top, where it belongs. A new source lands at the
bottom, and a source shared to you by someone else can be moved past but not
moved.

Each agent picks its source on its **AI** tab, and cloud agents can
additionally pin any **model** from that source's list (or follow its
default) — one Claude source can drive a cheap model for simple agents and a
top model for demanding ones. A change of source applies on the next Rebuild; a
change of model needs none, and counts from the agent's next message.

**Changing a source's default model** on a source that has agents opens a
"which agents adopt it" dialog rather than silently switching everyone: tick
the agents that should move to the new model (and rebuild them now, or on their
next rebuild), and every un-ticked agent is **pinned to the model it runs
today** so it never drifts. Agents that already pin their own model start
un-ticked and protected. (Local sources run one model for the whole GPU, so
they set-and-rebuild without the picker.)

**Costs per source** (v2.140.0): each paid source has the Usage chart for the
agents on it, folded or open (remembered per source; a folded one is not
loaded): the windows 1 hr … 1 mo, "What it went on", "By model", **By
agent** (who spends on this source), and spend over time with tokens on the
right axis. Calls the source **refused** (rate limits) shade their slice,
counted for everyone who draws on the source, since they share its limit.
Spend is kept per agent and model, so an agent that switched sources brings
its earlier spend along (`GET /v1/usage/spend?source=`). Under each source
one line stays, only while it is true: that it is being rate-limited now.
Every model list here is alphabetical, with numbers read as numbers.

**A model the subscription would refuse is refused here first** (v2.137.0).
On a Claude subscription, OpenClaw up to 2026.9.6 presents itself as an
older Claude Code, and Claude Opus 5.5 rejects that ("request format
rejected (HTTP 400)"). Choosing Opus 5.5 for such an agent (its model
picker, the Hatchabot agent's card, the CLI) is refused with the reason and
the way out: a newer runtime image on that agent, or an API-key source.
Measured on 2026.9.6, only Opus 5.5 is refused. The playbook has the entry.

**From the command line** (`hatchabot help` has every option):
`hatchabot sources` prints the same picture as text: each source with its
kind, whether it is shared, how many of your agents use it (and how many of
other accounts'), its id, and while it is in use its live spend (requests in
the last 5 hours and 7 days, refusals, the three heaviest agents, and whether
it is being rate-limited now); then the models in use, and each source's
agents with their model (pinned, or what it becomes at the next rebuild).
`hatchabot switch-source --to <source> [--agents a,b,c] [--rebuild]` moves
your agents, all of them or the ones named, onto one source in a single call;
each then waits for a rebuild unless `--rebuild` rebuilds them now, and an
agent it cannot move (busy, or a source that cannot run it) is listed with
the reason. `hatchabot ai <agent> <source> [--now]` does the same for one
agent, by the source's name or id (`hatchabot ai` alone lists them, and `hatchabot
ai <agent>` says which one it is on). The machine owner's `hatchabot
migrate-source <from> --to <shared source>`, the twin of the app's **Migrate
all off…**, moves **every** agent on a source, other accounts' included, and
rebuilds them: it lists them with their owners and asks first (`--yes` skips
the question); `--no-checkpoint` skips Chat → Memory (when the old source is
already dead), and `--recover` restores lost context afterwards, on the running
ones: a stopped or sleeping agent gets **Recover context** by hand from its own
owner once it is up.

A profile's **Shared** toggle lets every account on this server use it for
their agents. That is a credential hand-off, not a metered proxy — share only
with people you trust with the underlying key. Full detail:
[ai-profiles.md](ai-profiles.md).

## Archiving — more agents than bots

Telegram caps an account at roughly 20 bots, and every agent holds one whether
it is busy or idle. **Archive** (the foot of the agent's Overview, or drag its icon onto Archived) breaks that ceiling: the
agent is kept whole — container, volume, memory, members, settings — and stops,
but its bot goes back in the pool for another agent to lease. A pasted,
hand-minted token is parked in the pool too; it burns the same BotFather slot,
so it is just as worth recycling. When the agent has stayed stopped since a download to run elsewhere,
its bot is left to the copy. The dialog and the message after say so. A web-only agent has no bot, and they say nothing of one.

The one thing archiving does not preserve is the **chat address**. Members are
told so in the chat, by the old bot, before it is renamed:

> — archived — This agent has been put away for now. Nothing was lost… If it is
> brought back it will be on a NEW bot — ask whoever runs it for the new link.

**Restore** leases a fresh bot and boots the agent with everything it has
learned — SOUL/AGENTS/MEMORY and the rest of its workspace — intact. It is
a re-provision rather than a start, because the identity has to be leased again;
the new bot has a different `t.me` link, which you send from **Invite…**. Nobody
has to pair again — Telegram user ids are global rather than per-bot, so the
allowlist rebuilds itself, from the people Members lists and nobody else. Its
Discord and Slack bots, kept for it, know their people the same way. With no bot free in the pool it does not wait for
one: it comes back web-only (you talk to it in the app), and Alerts says "No
Telegram bot was free"; attach a bot later from its **Telegram** tab.
A clone, a child or an imported template does the same.

Archiving with "save the conversation to memory first" runs one agent turn
(about 20 seconds) before the agent stops; its tile spins with "Archiving —
saving its conversation to memory" from the click, and `hatchabot list` shows
ARCHIVING.

One caveat that is **not** specific to archiving: an agent's Telegram thread can
end for reasons outside Hatchabot's control (a `/new` or `/reset` in the chat,
and other triggers described in `docs/pre-production.md` §9). Archiving itself never deletes a transcript;
the previous one is kept beside the new one as `<session>.jsonl.reset.<timestamp>`
in the agent's session store.

Archive from RUNNING, STOPPED, or FAILED — a broken agent still sits on a token
somebody else could use. Archived agents collapse into a folded **Archived**
group at the bottom of the home screen, out of the sections you actually run.

An archived agent's page has **Restore** in its top bar. From the CLI: `hatchabot archive <agent>` and
`hatchabot unarchive <agent>` — *not* `restore`, which already means "restore
from a downloaded .hatchabot file".

## Adding tools to an agent

The runtime image is deliberately minimal and shared; tools belong to the agent
that needs them, on its own volume, installed **through chat with the agent**.
Every agent's `AGENTS.md` carries a managed "Installing tools" section (synced on
every rebuild; it was in `TOOLS.md` until v2.174.0, which OpenClaw 2026.9 no
longer puts in the prompt) that teaches it the rules of the house: no root and no apt;
static binaries into `~/.local/bin`; `npm install -g` (lands in
`~/.npm-global`); `pip install --target ~/.openclaw/pylibs`; OpenClaw skills via
`openclaw skills install`; and `~/.openclaw/on-rebuild.sh` for anything that
must be reconstituted outside `$HOME` after a rebuild. All of it survives
rebuilds because the agent's whole `$HOME` is the durable volume.

The base image itself changes rarely and deliberately — OpenClaw/Claude Code
version bumps via the candidate → smoke → promote flow in
`scripts/build-runtime-image.sh`, or a system package no static build can
substitute for.

**Rebuilds: when an agent needs one, and who does it.** A rebuild remakes an
agent's container from the current image and the current way of making
containers; its memory is kept. The app says why an agent needs one, at one
of two levels:
- **required**: it is still on docker's shared network, where other agents
  can reach it (containers made before the isolated network), or a release
  changed how containers are made and marked the change required;
- **recommended**: it runs an older image than the default (never for a
  pinned agent), or a release marked its change recommended.

**Rebuild at once** (⚙ Settings → Hosts → Automatic rebuilds, or
`hatchabot rebuild-policy --at-once N`; `HATCHABOT_REBUILD_CONCURRENCY`, 1–12,
default 6): how many rebuilds run at the same time on this machine — from a
bulk action, Rebuild all, or the automatic ones; the rest wait their turn and
their cards say so. Fewer is gentler on the machine and on the shared memory
engine: 2 or 3 while moving agents to a new OpenClaw line, which rebuilds
each one's memory index. Changing it applies to what is already queued.

What the machine does on its own is its owner's choice (⚙ Settings → Hosts →
**Automatic rebuilds**; or `hatchabot rebuild-policy`):
- *Required ones on their own* (the default): a required rebuild happens once
  the agent has been idle for 10 minutes, up to the Rebuild-at-once setting
  (default 6) together — never mid-reply,
  never the Hatchabot agent, never a stopped agent (a rebuild would start it).
  A stopped agent that needs one comes up rebuilt the next time it is started.
- *Required, plus the rest overnight*: recommended ones too, in the quiet hours
  (`HATCHABOT_REBUILD_QUIET_HOURS`, default `3-5`, in the agents' time zone:
  `HATCHABOT_TIMEZONE`, else the machine's).
- *Only when I press Rebuild*: nothing happens on its own.

**Rebuild every** (the same panel, or `hatchabot rebuild-policy --max-age <days>`;
`HATCHABOT_REBUILD_MAX_AGE_DAYS`, default 30, 0 for never): an agent whose
last rebuild is that many days back is rebuilt in the quiet hours, once it
has been idle for 10 minutes, whatever else it needs. Like every rebuild it
puts the agent on the current image (the fleet default, or the image it is
pinned to) and the current setup, so nothing waits on an agent nobody
touches. Not under *Only when I press Rebuild*; never a stopped or sleeping
agent, and never the Hatchabot agent. A running agent's tooltip on the home
screen says the night it comes due (*"Next rebuild due Mar 14, in the quiet
hours"*); a stopped or sleeping one is rebuilt in the first quiet hours after it
runs again.

A change of yours that needs a new container (another AI source, its browser, an
image pin, a chat app added or removed, where a bot answers) rebuilds a running
agent at once. A stopped or sleeping one is not started for it: it stays down,
its card says **A change is waiting**, and its next Start or wake is a rebuild
with the change in it, under any of these policies. **Switch AI source** in Bulk
actions, and a source's **Move agents here…** and **↪ Migrate all off…** (⚙
Settings → AI), work the same way, for other accounts' agents too. Only pressing
**Rebuild** on it starts a stopped agent, and the app says so first. A sleeping
agent given a Discord or Slack bot does come up, since nothing wakes it for
those.

`hatchabot rebuild --outdated [--required] [--dry-run]` rebuilds every running
agent that needs it and prints why; it exits non-zero when the server refused
any of them (busy, or held by another change), naming each, so a script can
retry; `hatchabot doctor` warns about containers still on the shared network.

**Per-agent image pin** (an agent's Advanced tab → Runtime, host owner only):
pin one agent to a specific image — a candidate build under test, or a derived
image with extra system packages — instead of promoting fleet-wide. Applies on
the next rebuild; its Runtime row shows the pinned tag; a pinned agent stops
getting "update available" from fleet promotes, since it deliberately doesn't
track `:latest`. Choosing **Fleet default** in the same list returns it to the
default.

**Derived images** (⚙ Settings → Advanced → Derived images, or `hatchabot image`,
host owner only):
the first-class form of "this agent's owner needs ffmpeg + LaTeX". An image
`FROM hatchabot-runtime:<base>` plus Dockerfile lines — for system packages
(apt) a volume install can't provide — that an agent is then pinned to. In the
app you **ask the management agent** for one ("build an image with ffmpeg"): it
writes the lines and files the change, and nothing builds until you press
Confirm — the web form that used to take raw Dockerfile lines is gone, since
getting them right by hand is expert work. That part lists every derived image in
one table (state, contents, what pins it) with Rebuild, Log and Delete. Your
lines run as **root** (the base ends as `USER node`), then the image restores
`USER node`, the runtime contract the volume (uid 1000) and Claude Code depend
on; you never write your own `FROM`/`USER` (a heredoc's text may say `USER`:
a script's `USER=…` is the script's). Every line is judged as an instruction,
since docker could read it as one: a line that begins with `FROM`, with a
`RUN` whose flags are not allowed (such as `--device`), with a `COPY --from`
(it would copy another image's files in: any image on the machine, or one
Docker can pull with its logins), with an `ADD` of a URL or a git address
(Docker fetches it from the machine's own network: download it with
`RUN curl` instead), or with a `LABEL` of Hatchabot's own is
refused even in a heredoc's text or in a line that goes on. A heredoc's name is a
plain word such as `EOF` (letters, digits and `_`, quoted or not), and a line
that goes on to the next ends with one `\`, never two. A build whose image would not run
as `node` (a line that hides that last `USER node`), or is not built on its
base (a `FROM` hidden in the lines), fails, saying so, and the image agents
run on is left as it was. The image is tagged
`hatchabot-runtime:derived-<name>`; the Dockerfile is kept so **Rebuild**
reruns it against a promoted base after a fleet upgrade. Delete is refused while
an agent still pins it. From the CLI:
`echo 'RUN apt-get update && apt-get install -y ffmpeg' | hatchabot image derive media`,
then `hatchabot image pin <agent> media`. Both `image derive` and `image rebuild`
follow the build they started through its final output. If the CLI falls behind,
it reports how many bytes it missed. Use `hatchabot image log media` to read
the end of the saved log. Building runs a Dockerfile on the box,
a privilege the local-host owner already has — so it, and the pin, are
host-owner gated and never exposed to a co-tenant.

**Memory search engine** (an agent's Advanced tab, under Runtime): where its
semantic memory search runs — the engine built into its image (today's
default), or *this machine's shared service* below, which the machine's owner
turns on first (an agent owner cannot start it by switching). Applies on the agent's
next Rebuild, which then re-indexes its memory (minutes; keyword search and
replies continue meanwhile) and checks the engine answers; the row says
"memory index ready" or what went wrong. An agent whose service cannot be had
(on a runner, or the service down) is built on its own engine and says so —
never left without one. Switching back re-indexes the same way. CLI:
`hatchabot embedder use <agent> shared|baked`.

**The whole fleet** (Settings → Hosts → *Memory search service*, machine owner): how
many agents are on the shared service, what **new agents** get (their own
engine, or the shared service — `HATCHABOT_EMBED_DEFAULT`), and **Move the
rest**: *now* rebuilds the idle running ones through the queue, two at a
time, and leaves any agent that spoke in the last ten minutes for the quiet
hours; *overnight* leaves them all to the quiet hours of the rebuild policy.
Nothing moves mid-conversation. *Move all back* returns every agent to its own
engine the same way. CLI: `hatchabot embedder default [shared|baked]`,
`hatchabot embedder move-all shared|baked [--now]`.

**Sleep** (`HATCHABOT_HIBERNATE_AFTER`, off unless set; `hatchabot
hibernate|wake <agent>`): an agent quiet that long is stopped with its volume
kept and shows 💤 *Asleep*. Someone writing to it on Telegram, you opening its
console, or `hatchabot ask` wakes it; the first reply after a sleep takes
about a minute (the message is noticed within 20 s, then the gateway starts).
Never put to sleep:
agents on Discord or Slack (nothing queues their messages), agents with their
own scheduled tasks, and agents set to stay awake (`hibernate: "never"`).

**Memory search service** (⚙ Settings → Hosts → *Memory search service*,
machine owner; `hatchabot embedder [status|start|stop|restart]`). It turns
itself on when Hatchabot starts on a machine whose runtime image has no engine
of its own (every image since 2026.9.6), and the first time the machine
owner's own agent needs it; a Stop is remembered, and nothing turns it back
on but the owner. One engine
on this machine for every agent's semantic memory search, instead of one
inside each agent (about 290 MB each). Two hardened containers: the engine
(llama.cpp serving the same EmbeddingGemma model the runtime image bakes,
copied out of it on first start, or downloaded and checksum-verified if the
image lacks it) on an internal network,
and a small *door* that checks each agent's own key, rate-limits per agent
(`HATCHABOT_EMBED_PER_MIN`, 600 calls, and `HATCHABOT_EMBED_MB_PER_MIN`, 8 MB
of text a minute), caps bodies and inputs, and logs only the
agent id, count, bytes and time — never a body. The door is published on the
address agents reach this machine at (`HATCHABOT_EMBED_BIND`, port
`HATCHABOT_EMBED_PORT`, 8093). Once on, a health loop restarts it if it falls
over; a deploy of Hatchabot itself does not touch it. Nothing uses it until
an agent is switched to it; it is safe to leave off. `HATCHABOT_EMBED_URL`
(with `HATCHABOT_EMBED_KEY` and `HATCHABOT_EMBED_MODEL`) points switched agents
at a server you already run instead (Ollama speaks the same API); no container
is started then. The service keeps its files beside the database: the model
in `<data>/models/`, the key file and the on/off marker in `<data>/embed/`.

**A pin travels as its recipe.** An image is never copied between machines;
its recipe is: what its base was built from, the extra apt packages recorded in
the image's labels, and a derived image's Dockerfile lines. Built on the other
machine, for its own CPU, in minutes.
- **Its base there** is found by what it was built from, never by its name:
  every runtime image says so in its label `org.hatchabot.build-inputs` (its
  OpenClaw, memory search engine, Node, messaging and baked plugins, packages,
  and which of those were set by hand). An image there of the very same layers
  (a copy Install image made), or one built the same way, is the base; the
  base a derived image there is already built on stays its base while it is
  one of those. Either way it must run as the base does: the same user,
  entrypoint, command, environment, volumes, working folder, ONBUILD steps,
  shell and stop signal, so an image built by hand FROM the base with only a
  `USER root`, an `ENV` or a `VOLUME` (its layers and label are the base's) is
  not one. The refusal says one of the two was built by hand, and since
  which is not known there, gives each its fix: the one there built by hand,
  build that OpenClaw there or take it out of the runtime repository; the
  agent's, make it a derived image where it was made, so its lines travel.
  A base taken by its name (from before 2.191.0) is held to how it ran too.
  A recipe or file from before 2.193.0 does not say how its base runs, and
  is matched as before. A Node
  patch, the plugins' versions (unless set by hand), Claude Code and the
  release may differ; nothing else may. A base with packages is matched by one
  with the same packages, or by one with none, and they are laid on. Nothing
  there built that way: the published image of that OpenClaw is pulled and
  judged the same way; still none, it says what differs and how to build one
  there: that OpenClaw, with its packages and engine, by the Hatchabot agent
  on this machine; its settings by hand, by hand
  (`scripts/build-runtime-image.sh`); and when a build by the Hatchabot agent
  would have another Node or other messaging plugins built in, none is
  offered. It builds nothing. An image built before the label (or a file from before it) is
  matched by its layers, else by its base's name, as before.
- **The image built there** is used only once it is seen to run as `node`, to
  be built on that base (its layers begin with the base's), and to carry the
  base's own `org.hatchabot.*` labels and those the build sets, no others
  (nor a `hatchabot.*` one, which its agents' containers carry):
  built to a name of its own (`hatchabot-runtime-check:…`), it takes the pin's
  name only then. Anything else (lines from a file that hide the last `USER
  node`, start another image, or set one of those labels) is refused with why,
  and the pin's name there is left as it was.
- **Move to a runner** (same cluster): rebuilt there automatically; only if it
  can't be (no base built that way, a failed build) does the move offer the
  runner's default image instead.
- **Download a copy** (`.hatchabot`): the file carries the recipe. Importing it
  where that image already exists just pins it. A file from a fleet whose
  images have another name (`HATCHABOT_IMAGE`) is read in this one's, unless an
  image of the file's own name is there: its `example-runtime:derived-media` is
  this fleet's `hatchabot-runtime:derived-media`, and the agent is pinned to
  that. Where it doesn't exist, the import
  stops and **shows what building would run**; only that machine's owner can
  choose Build (the lines run as root while building), and anyone can choose the
  default image. The file is untrusted: a recipe with its own `FROM`, `USER`, a
  build mount or network, a `COPY --from` another image, an `ADD` of a URL, a base from outside its own fleet, a name with a
  registry's host or port, or a
  package name that isn't one is never built, nor are a Node or plugins the
  file says were set by hand: they are only matched. A derived image arrives
  listed among that machine's images, so it can travel on from there, with the
  packages laid on its base kept apart from its own lines (which keep their
  8,000 characters); one of the same name that builds something else (other
  lines, or a base built another way) is never replaced. A derived image's own
  lines may not set `org.hatchabot.*` or `hatchabot.*` labels: a line that plainly does is
  refused as it is saved, and one that does through a variable or a hidden
  `LABEL` fails the build. CLI: `hatchabot restore <file>`
  asks the same question, or takes `--build-image` / `--drop-pin`.
- **Move to another Hatchabot** (CLI: `rehost`): rebuilt there if the server token you
  registered belongs to that server's owner; otherwise refused with the source
  left as it was. `--drop-pin` runs that server's default image instead.
- Messaging-app plugins (Slack, Discord) come only from the base, so a runner
  whose base lacks them can't rebuild an image that has them.

## Bots census

Telegram caps an account at about 20 bots and offers no API to list them —
`@BotFather → /mybots` is the only complete list. Paste it into **Settings →
Messaging → Telegram → Every bot this server has a token for → Compare with
BotFather's list** and the app names the strays
(at BotFather, unknown here), the ones known here but missing from the paste,
and the matched-but-dead. `scripts/mybots.py` prints that list for you, but it
signs in as your Telegram *account* over MTProto — run it on your own machine,
never on the server, and delete its session afterwards. Meanwhile,
`hatchabot bots [--check]` enumerates every bot this install (and each
registered peer server) uses: **in-use** (a running agent), **reclaimable**
(a stopped/failed agent, or an unleased pool bot), or **dead** (`--check`
asks Telegram). A `⇄ also` marker flags a bot appearing in two places — a
move or adopt leftover. Anything it can't see, check at @BotFather →
`/mybots`.

## When something goes wrong: Report a problem and the knowledge pack

Four ways in, cheapest first (the README's "When something goes wrong" says
the same):

1. **`hatchabot doctor`** checks the install and prints a fix for each
   problem.
2. **Ask your Hatchabot agent.** It checks the playbook first, then reads the
   code of the release installed here (see
   [Your Hatchabot agent](#your-hatchabot-agent-the-manager)).
3. **Use the coding assistant you already have.** Every install carries
   `AGENTS.md` at its root (v2.136.1), which Claude Code, Codex, Gemini CLI,
   Cursor and Copilot read on their own. It points them at the **knowledge
   pack** (v2.136.0): `docs/troubleshooting.md`, the index of the known
   problems, which lists each area and what it covers, with one entry for
   each problem in the area files of `docs/troubleshooting/` (the symptom as you see it, how to check, the
   cause, the fix, the release that fixed it, and the code), and
   `docs/architecture-map.md`, where each feature's code is, the index of
   its sections in `docs/architecture-map/`. Open the
   assistant in your Hatchabot folder and describe the problem. Measured on ten real problems, the pack took both
   Claude Code and Codex from 18 of 20 to 20 of 20, with a half to a third of
   the tokens. A test keeps the pack true: every file and function it names
   must still exist, and every "fixed in" must be a release.
4. **Report a problem** (v2.135.0; the link at the foot of the home screen,
   or the account menu): describe what went wrong and Hatchabot adds what a
   fix needs (version, platform, `hatchabot doctor` for the machine owner,
   the last three days' failures, an agent's state, model and last log
   lines). Keys, file paths, IP addresses, Tailscale names, email addresses,
   your username and the machine's name are masked. You read the whole issue
   and can edit it; **Open on GitHub** opens it filled in, and you submit it
   with your own account. Hatchabot itself never sends anything. Details:
   [field-reports.md](field-reports.md).

## CLI + management bot

The `hatchabot` CLI speaks the same API as the web app — create, list, logs,
snapshots, moves, adopt, backups, health, usage, and more. Run
`hatchabot help` for the full list; configure it via
`~/.config/hatchabot/env` or mint a token in **⚙ Settings → Security** and
`hatchabot login`. That tab also lists the tokens this account has minted —
what each is called, when it was made and last used — with **Revoke**.

**The commands, by job.** `<agent>` is an agent's name or slug (any case),
or four or more characters of its id; an option the help does not list is
an error, never a guess; `--yes` skips a destructive command's question.

- **This machine:** `doctor` (checks the install and prints the fix for
  each problem; `--json` for a program), `upgrade [channel|vX.Y.Z]` (also
  how you roll back), `reach` (public access, [public-access.md](public-access.md)),
  `accounts list | create <user> [--host-owner] [--cli-token] |
  reset-password <user>` (run on the machine itself: the way back in when
  the owner is locked out), `second-factor reset <user>` (a lost phone:
  clears that person's passkeys, authenticator app and backup codes; your
  own asks for your password), `rebuild-policy`, `runtime` (the image's
  OpenClaw version against the newest), `upgrade-image`, `image …`,
  `embedder …`, `top`, `bots [--check]`.
- **Agents:** `list [--all]` (`--all`, the machine owner: every account's
  agents with their owner, to find another login's leftovers), `create`,
  `rename`, `start | stop | rebuild [--wait]`, `rebuild --outdated`,
  `hibernate | wake`, `retry [--wait]` (a FAILED setup), `skip-telegram`
  (finish one parked on "paste a bot token" as web-only), `archive |
  unarchive [--wait]`, `delete` (asks for the name unless `--yes`), `health`
  (exits 1 when it does not answer), `logs`, `events`,
  `console [--check]`, `usage`, `memory`, `swap`, `browser`.
- **Talking to one:** `ask <agent> <message>` (the console from a terminal;
  stdin when there is no message; `--json`), `tasks` (its schedule: list,
  `add`, `run [--wait]`, `runs`, `pause | resume | rm`), `checkpoint` (Chat
  → Memory now), `snapshot`, `snapshots`, `revert`.
- **What it can reach:** `folders <agent>` lists its folders and repos;
  `folders <agent> add <path> [--rw]`, `add-repo <git-url> [--rw |
  --public]` (prints the deploy key to add), `rm <name>`; `env <agent> [set
  <NAME> | rm <NAME>]` (names only are shown; a value left off is read from
  stdin, out of shell history); `files`, `get`, `put`; `app inspect |
  install | create | update | rollback | status | remove`
  ([apps-in-agents.md](apps-in-agents.md)).
- **People and bots:** `invite`, `pairing`, `approve`, `deny`, `members`,
  `kick`, `users`, `token <agent>` (reveals its bot token), `telegram remove`,
  `discord add | remove`, `slack add | remove`.
- **AI sources:** `sources`, `switch-source`, `ai`, `migrate-source` (*AI
  sources* above).
- **Copies and moves:** `download` (a full private copy), `restore <file>`,
  `share [--include-memory]` (a template), `import <file>` (a template as a
  new agent; asks for its setup fields), `clone`, `adopt`, `move <agent>
  <machine>` (this machine and its runners), `servers [add]` and `rehost
  <agent> <server>` (another Hatchabot), `backups [list]` and `backups
  restore <agent name> <YYYY-MM-DD> --yes` (from a nightly set, machine
  owner). Moves, imports and restores run on the server: the command follows
  each step until it ends (exit 1 when it failed, was undone or waits for a
  choice; `--no-wait` returns at once), and `ops [--all] [--json]` and `ops
  recover <op-id> <action>` show and settle long operations, as the app's
  Alerts do.

Managing the fleet from chat is the **Hatchabot agent's** job (see *Your
Hatchabot agent* above). The separate Telegram management bot that used to do it
was **removed in v2.0.0**; the broker it shared with the app — propose, confirm,
execute — is what the agent files its cards through. If one is still running on
an older install: `systemctl --user disable --now hatchabot-mgmt-bot`, delete
`.env.mgmt`, revoke its token under ⚙ Settings → Security, and `/deletebot` the
bot at @BotFather.

## Smoke test

`npm run smoke` runs a fully isolated end-to-end test: a throwaway control
plane on its own port and Docker namespace adopts an agent against real
Docker and a real Telegram bot, then tears everything down — it never touches
your real server or agents. Put a throwaway BotFather token in a git-ignored
`.env.smoke` at the repo root (`HATCHABOT_SMOKE_BOT_TOKEN=…`); without one
the test skips cleanly, so it's safe in CI or cron.

## Resources: clearing the peaks

The **peak** column is the most memory a container has used since it started,
and **cap hits** how often it ran into its cap — both kept by the kernel, so
they only ever grow. **Clear peaks** (the whole view) or the × beside one
agent's peak forgets them: cap hits count from that moment, and the peak
becomes the highest reading seen since (the column says when you cleared it).
The containers keep running; nothing else changes.

