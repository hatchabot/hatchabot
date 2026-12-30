# Troubleshooting

Known problems, as the person running Hatchabot sees them, with what causes them and how they were fixed.
The entries are in the files of `docs/troubleshooting/`, a file per area, listed below in order, each with what the area covers.
Search those files for the exact text you see (an error, a `hatchabot doctor` line, a tile or log message).
Each entry says how to **confirm** it before acting: run that check first, since several symptoms share their wording.
**Fixed in** names the release that fixed it in code: on an older install the fix is to upgrade (`hatchabot upgrade`); `—` means a setting or the machine; `— (unreleased, HB-NNNN)` a fix no release has yet, which the release that ships it names in its place (`scripts/fixed-in.mjs`).
**Code** names the file to read to go deeper.
A new entry goes in its area's file and changes nothing here; a new area is a new file there with a `Covers:` line under its title, which `node scripts/docs-archive.mjs playbook` lists here.

## [Skills](troubleshooting/skills.md)

Covers: choosing an agent's skills, updating them and their history, skill practice, and the Images skill.

## [Install and upgrade (part 1 of 3)](troubleshooting/install-and-upgrade-1.md)

Covers: installing, upgrading and rolling back Hatchabot, `hatchabot doctor`, the service and its `.env`, the setup guide, and uninstalling.

## [Install and upgrade (part 2 of 3)](troubleshooting/install-and-upgrade-2.md)

## [Install and upgrade (part 3 of 3)](troubleshooting/install-and-upgrade-3.md)

## [Sign-in and accounts](troubleshooting/sign-in-and-accounts.md)

Covers: signing in (shared password, family accounts, Google), second factors and passkeys, invitations and reset links, and switching how people sign in.

## [AI sources and Claude login](troubleshooting/ai-sources-and-claude-login.md)

Covers: AI sources and their models, Claude logins and tokens, local model sources, classes, and moving an agent to another source.

## [Telegram, Discord and Slack (part 1 of 2)](troubleshooting/telegram-discord-and-slack-1.md)

Covers: agents' Telegram bots and the bot pool, Discord and Slack, who can reach an agent there (invitations, knocks, members), and changing or detaching a bot.

## [Telegram, Discord and Slack (part 2 of 2)](troubleshooting/telegram-discord-and-slack-2.md)

## [Agents, builds and rebuilds (part 1 of 2)](troubleshooting/agents-builds-and-rebuilds-1.md)

Covers: making, starting, stopping, sleeping and rebuilding an agent, its health and Checks, its core files, and its tile on the home screen.

## [Agents, builds and rebuilds (part 2 of 2)](troubleshooting/agents-builds-and-rebuilds-2.md)

## [Memory and conversations](troubleshooting/memory-and-conversations.md)

Covers: an agent's memory and memory search, its conversations and their context across restarts and switches, and exported chat history.

## [Console and web chat](troubleshooting/console-and-web-chat.md)

Covers: the console (OpenClaw's own chat page), its pairing and device approval, web chat for guests, and how chats show on a phone.

## [Runners](troubleshooting/runners.md)

Covers: runners, the other machines that host agents: connecting them, the agents on them, their tunnels, and the images copied to them.

## [Backups and restore](troubleshooting/backups-and-restore.md)

Covers: nightly and on-demand backups, restoring an agent or the install, pruning, the restore drill, and recovery readiness.

## [Usage, costs and budgets](troubleshooting/usage-costs-and-budgets.md)

Covers: Usage and its token figures, spending, budgets and their pauses, loops under Alerts, and the quality guard.

## [Scheduled tasks](troubleshooting/scheduled-tasks.md)

Covers: an agent's scheduled tasks: their schedules, runs and results, and tasks brought over from OpenClaw.

## [Tailscale and public access](troubleshooting/tailscale-and-public-access.md)

Covers: reaching Hatchabot from elsewhere: Tailscale, the public address, the links and QR codes that name an address, and sign-in limits there.

## [The Hatchabot agent](troubleshooting/the-hatchabot-agent.md)

Covers: the Hatchabot agent (the manager): its tools, search_source and check_known_problem, and Report a problem.

## [Docker, disk and memory](troubleshooting/docker-disk-and-memory.md)

Covers: Docker, free disk space, the machine's memory and swap, agents' memory caps, and Resources.

## [Browser voice and Telegram voice notes](troubleshooting/browser-voice-and-telegram-voice-notes.md)

Covers: talking to an agent by voice in the browser, and Telegram voice notes.

## [Runtime images](troubleshooting/runtime-images.md)

Covers: the runtime images agents run on: OpenClaw versions, pins and candidates, base and derived images, and images with extra packages.

## [Moves, copies and adopts (part 1 of 2)](troubleshooting/moves-copies-and-adopts.md)

Covers: moving an agent to another machine or Hatchabot, exports and imports, clones and new children, templates, and adopting an agent from OpenClaw.

## [Apps in agents](troubleshooting/apps-in-agents.md)

Covers: apps from a repo: installing, updating, rolling back and stopping them, their settings and tests, and the scheduled tasks they bring.

## [Files, folders and repos](troubleshooting/files-folders-and-repos.md)

Covers: an agent's files and core files (SOUL.md, AGENTS.md), uploads and downloads, shared folders, setup values, snapshots, and repos as data sources.

## [Google connections and access](troubleshooting/google-connections-and-access.md)

Covers: Google accounts connected to agents, the Google OAuth client, and Access: who can reach an agent, and with what.

## [Keys and web search](troubleshooting/keys-and-web-search.md)

Covers: API keys, and agents' web search: Brave, DuckDuckGo and Gemini.

## [The agent's browser](troubleshooting/the-agents-browser.md)

Covers: the browser an agent uses, the Sign in to a site panel, and Keep its logins.

## [The web app](troubleshooting/the-web-app.md)

Covers: the web app itself: the home screen, Alerts, dialogs and settings, icons, and what it shows across agents.

## [Releases, CI and live tests](troubleshooting/releases-ci-and-live-tests.md)

Covers: for whoever works on Hatchabot: releasing, CI and the gates, and the live tests.

## [Moves, copies and adopts (part 2 of 2)](troubleshooting/moves-copies-and-adopts-2.md)
