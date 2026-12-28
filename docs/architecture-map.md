# Architecture map

Where the code for each part of Hatchabot lives, so a diagnosis can go
straight to the right file. Each feature's HTTP routes are a file in
a folder of `src/api/` (`registerXRoutes`), and its rules a service in a folder of
`src/orchestrator/` (`createX`), which knows nothing of HTTP. The web app's
code is some 35 files in `web/app/` of up to 1,750 lines each. Do not read
them top to bottom: search for the route string or function name listed
below, then read around the hit.

Conventions used here:

- `src/api/data/backupRoutes.ts` — `'/v1/backups/run'`: routes are written as they appear in their file, quotes included, so a literal search finds the handler.
- Web functions are names of functions in the file in `web/app/` named before them; search for "function name(" to find one. Markup (an element's id or class) is in `web/index.html`.
- A button's or field's action is its `data-on-click` (or `data-on-change`, …) attribute in `web/index.html`, or `onAction('click', 'name', …)` where a script in `web/app/` builds it: search for the name.
- Tests live in the test folder, usually named after the module: `test/budgets.test.ts` covers src/orchestrator/usage/budgets.ts.
- `docs/features.md` explains what each feature does for a person.
- `docs/field-reports.md` explains Report a problem and field reports.
- On each bullet, the names after the path are literal strings in that file: functions, route strings, table names or tool names.

## [The service and startup](architecture-map/the-service-and-startup.md)

## [Install and upgrade](architecture-map/install-and-upgrade.md)

## [Sign-in and accounts](architecture-map/sign-in-and-accounts.md)

## [AI sources and Claude login](architecture-map/ai-sources-and-claude-login.md)

## [Creating, provisioning and rebuilding agents](architecture-map/creating-provisioning-and-rebuilding-agents.md)

## [Data sources: git repos and folders](architecture-map/data-sources-git-repos-and-folders.md)

## [Curated skills per agent](architecture-map/curated-skills-per-agent.md)

## [Google connections and what each agent can reach](architecture-map/google-connections-and-what-each-agent-can-reach.md)

## [The runtime provider and Docker (local and runners)](architecture-map/the-runtime-provider-and-docker-local-and-runners.md)

## [Moves, import and export](architecture-map/moves-import-and-export.md)

## [An agent's definition and its secrets](architecture-map/an-agents-definition-and-its-secrets.md)

## [Apps in agents](architecture-map/apps-in-agents.md)

## [Telegram and other chat apps](architecture-map/telegram-and-other-chat-apps.md)

## [Web chat and the OpenClaw console](architecture-map/web-chat-and-the-openclaw-console.md)

## [Browser voice](architecture-map/browser-voice.md)

## [The Hatchabot agent (manager) and its tools](architecture-map/the-hatchabot-agent-manager-and-its-tools.md)

## [Keys, web search and the machine's defaults](architecture-map/keys-web-search-and-the-machines-defaults.md)

## [An agent's own browser](architecture-map/an-agents-own-browser.md)

## [Memory and the memory search service](architecture-map/memory-and-the-memory-search-service.md)

## [Agents consulting each other](architecture-map/agents-consulting-each-other.md)

## [Backups and restore](architecture-map/backups-and-restore.md)

## [Health, reconcile and the event log](architecture-map/health-reconcile-and-the-event-log.md)

## [Costs, usage, budgets and the token steward](architecture-map/costs-usage-budgets-and-the-token-steward.md)

## [Images](architecture-map/images.md)

## [Reaching Hatchabot from elsewhere: Tailscale and public access](architecture-map/reaching-hatchabot-from-elsewhere-tailscale-and-public-access.md)

## [Report a problem](architecture-map/report-a-problem.md)

## [The web app's main screens](architecture-map/the-web-apps-main-screens.md)

## [Agent settings navigation](architecture-map/agent-settings-navigation.md)

## [Live-test failure evidence](architecture-map/live-test-failure-evidence.md)

## [OpenClaw compatibility](architecture-map/openclaw-compatibility.md)

---

The sections above are each a file in `docs/architecture-map/`, a file per part of Hatchabot: search those files, or read the one you need. A new section is a new file there; `node scripts/docs-archive.mjs map` adds its link above.
