# Architecture map: An agent's definition and its secrets

Part of the architecture map: [docs/architecture-map.md](../architecture-map.md) says how to read it and lists every section's file.

## An agent's definition and its secrets

Its setup values, a master's definition pushed to its children, its environment values, its gateway credential and the bot token its parked setup waits for (HB-0808 step 15, part C).

- `src/api/agents/definitionRoutes.ts` — `registerDefinitionRoutes`, `'/v1/agents/:id/params'`, `'/v1/agents/:id/push-definition'`, `SetupValuesBody`: the routes; each finds the agent and checks it is not busy (`busyNow`) where the old route did. A merged proposal's push comes to the push route by `app.inject` (`src/api/chat/memoryRoutes.ts`).
- `src/orchestrator/definition/agentDefinition.ts` — `createAgentDefinition`, `AgentDefinition`: the definition service, built once in `registerRoutes` and on the route context as `ctx.definition`; no state, no timer.
- `src/orchestrator/definition/setupValues.ts` — `createSetupValues`, `prepare`, `NoPlaceholders`, `recordApplied`, `withLiveSections`: setup values applied (or reset) in place: the checks before the busy flag, then, in the agent's core-files turn and under its busy flag, the layer seeded from a master's own files on its first edit, the files rendered (AGENTS.md with the sections Hatchabot keeps as the live file has them, HB-0959), snapshot first (`pre-params`), and all written or none.
- `src/orchestrator/definition/definitionPush.ts` — `createDefinitionPush`, `push`, `readCapped`, `assertMasterCurrent`, `assertChildCurrent`: the push, four children at a time to one deadline, each in its core-files turn; each child keeps its own values, Data sources and Google accounts; its managed sections are written again after (`syncDocsHeld`, the docs sync in docsSync.ts).
- `src/api/agents/agentSecretRoutes.ts` — `registerAgentSecretRoutes`, `'/v1/agents/:id/gateway'`, `'/v1/agents/:id/env'`, `'/v1/agents/:id/env/:envId'`, `'/v1/agents/:id/channel-token'`, `AddEnv`, `BotTokenBody`: the routes; owner only.
- `src/orchestrator/agentSecrets/agentSecrets.ts` — `createAgentSecrets`, `AgentSecrets`: the agent secrets service, built once in `registerRoutes` and on the route context as `ctx.agentSecrets`; no state, no timer.
- `src/orchestrator/agentSecrets/envValues.ts` — `createEnvValues`, `add`, `remove`: an agent's environment values, each a secret in the secret store (`agent-env/<id>`), checked again after the store's wait (HB-0285); the name policy is `src/domain/envPolicy.ts`.
- `src/orchestrator/agentSecrets/botTokenStep.ts` — `createBotTokenStep`, `answer`, `sameTokenAgain`, `claim`, `unclaim`: the bot-token step of a parked setup: a pasted token checked with Telegram, a hand-built workspace's bot reused (the machine's owner only), or web only; claimed with no wait between the check and the mark.
- Tests: `test/definitionService.test.ts`, `test/agentSecretsService.test.ts` (no HTTP server).
