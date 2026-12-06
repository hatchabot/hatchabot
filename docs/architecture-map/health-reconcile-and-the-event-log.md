# Architecture map: Health, reconcile and the event log

Part of the architecture map: [docs/architecture-map.md](../architecture-map.md) says how to read it and lists every section's file.

## Health, reconcile and the event log

The database says what each agent should be; reconcile compares that with
Docker at boot and on a timer and mends the recorded state (it never starts or
removes containers). A health check asks the agent's own gateway whether it is
really working. Every notable step is recorded as an agent event, shown in the
Setup log and Activity.

- `src/orchestrator/lifecycle/reconcile.ts` — `reconcileAgents`, `startReconcileLoop`, `reconcileEventLog`: registry versus Docker; its findings about an agent go to that agent's timeline too. It leaves alone an agent whose operation is not over (`activeOperationFor`).

### Durable operations (long changes that survive a restart)

A long change records itself in the `operations` table as it goes: what was
asked, the last step done, the outcome, and what the owner may do next. An
agent whose operation is running, was interrupted by a restart, or is held for
a choice is busy on disk: Start, Rebuild, Archive, Move, Delete, Wake and Retry
refuse with its line. At boot, after the first reconcile, each interrupted one
is finished, undone or held by its kind's rule (docs/operations-and-one-interface-design.md, docs/moving-agents.md).

Kinds: move-host, migrate, import (v2.154.0); restore-backup, restore-snapshot,
archive, rebuild, provision, app-install / app-update / app-rollback,
install-image and backup-run (v2.155.0); restore-drill (v2.157.0); adopt-workspace (v2.191.0); base-build, a default base build, settled as the images service is built (`createRuntimeImages`, v2.193.0). A rebuild or a setup is recorded
(`queued` while it waits its turn) but its guard stays in memory
(`BACKGROUND_KINDS`): it refuses nothing on disk until a restart cuts it off.
An image copy, Back up now, a restore drill and a default base build are a machine's operations (no agent): the
Activity list reads them from the table (`listMachineOperations`).

In the background (v2.156.0): a move (`move-host`), a move to another
Hatchabot (`rehost`), a full-copy import, a backup restore and a snapshot
restore answer `202 { operation }` once validated and begun (`runInBackground`;
a move to another Hatchabot after its preflight), and go on after the answer.
`?wait=1` keeps the old answer. `POST /v1/agents/restore` stays synchronous
unless `?async=1`: the other Hatchabot's migrate reads the agent from its
answer. The page and the CLI follow `GET /v1/operations/:id`; Activity shows
one row per operation (its op.* lines and what it logged meanwhile left out of
the feed, kept in the agent's own timeline).

- `src/orchestrator/coordination/operations.ts` — `beginOperation`, `STEPS`, `BACKGROUND_KINDS`, `operationRefusal`, `activeOperation`, `markInterrupted`, `publicOperation`, `currentBootId`, `operationsOverFor`, `STARTS_IT_AT_ITS_END`: the record, each kind's steps, and the on-disk busy check; a wait for an agent's operations to be over, and the kinds whose end starts the agent as Start does.
- `src/orchestrator/coordination/operations.ts` — `runInBackground`, `operationTitles`, `operationSummary`, `spanWords`, `STATUS_EVENT`: a long change answered at once and run on; its words ("Moving to Laptop runner", "Moved to Laptop runner · 3 min").
- `src/orchestrator/lifecycle/operationsResume.ts` — `resumeOperations`, `startResumeOperations` (the same pass, with `settledFor`: one agent's own operations settled, for what waits only for that agent), `resumeBackground`, `recoverOperation`, `retryHeldOperations`, `startOperationRetryLoop`: settling interrupted operations at boot (a queued rebuild queued again; a setup or rebuild whose container is up and answering has its remaining steps run; otherwise reconcile's rules), the owner's choices (run under the agent's busy flag, whose reservation the restart rule goes on under rather than take the agent again: `reuse`, in `runProvisionSteps` and `finishInterruptedRebuild` in `provisioning/setup.ts` and `provisioning/rebuild.ts`, HB-1465), and the 10-minute pass.
- `src/orchestrator/lifecycle/reconcile.ts` — `applyReconcileRule`: reconcile's rules for one agent, also how an interrupted rebuild or setup is settled.
- `src/orchestrator/provisioning/runtimeSpec.ts` — `reapplyCurrentSettings`: this installation's settings over a restored volume (a backup restore, and its finish after a restart).
- `src/store/store.ts` — `operations`, `insertOperation`, `updateOperation`, `activeOperationFor`, `listMachineOperations`, `listAppPendingAgents`, `pruneOperations`: the table (kept 90 days, at least 50 per agent).
- `src/store/store.ts` — `eventsForOperation`, `withoutOps`: an operation's own steps (the Activity row that opens), and the feed without them.
- `src/api/agents/lifecycleRoutes.ts` — `'/v1/operations'`, `'/v1/operations/:id'`, `'/v1/operations/:id/recover'`, `RecoverBody`; `src/orchestrator/lifecycle/power.ts` — `startRefusal`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `kickRebuild`, `kickProvision`; `src/api/agentChecks.ts` — `busyNow`; `src/api/machine/healthRoutes.ts` — `'/v1/events'`; `src/orchestrator/health/healthChecks.ts` — `feed`; `src/api/machine/machineRoutes.ts` — `'/v1/hosts/:id/install-image'`; `src/api/data/backupRoutes.ts` — `'/v1/backups/run'`: the API, the guards, the recorded queue, and a machine's operations in Activity.
- `src/api/operationReplies.ts` — `createOperationReplies`, `waitAsked`, `accepted`, `backgroundError` (on the route context too); `src/api/data/transferRoutes.ts` — `'/v1/agents/:id/move-host'`, `'/v1/agents/:id/rehost'`, `'/v1/agents/import'`, `'/v1/agents/restore'`; `src/api/data/backupRoutes.ts` — `'/v1/backups/restore'`, `'/v1/agents/:id/snapshots/:snapId/restore'`: the routes that answer 202 and run on.
- `src/cli.ts` — `followOperation`, `startedOperation`, `opsTable`, `'ops'`, `'move'`, `'backups'`: `hatchabot ops [agent]`, `ops recover`, `move`, `backups restore`, and following an operation a command started.
- `src/mgmt/broker.ts` — `followOperation`: the Hatchabot agent's tools wait for an operation they started to end.
- `src/mgmt/restTools.ts` — `list_operations`, `recover_operation`: the Hatchabot agent's tools for them.
- `web/app/operations.js` — `opNotice`, `recoverOp`, `agentAttention`: a held operation in the sheet's Overview and under Alerts.
- `web/app/operations.js` — `v2OpLine`, `v2FollowOp`, `v2WatchOps`, `v2OpTick`; `web/app/spend.js` — `v2ActOpRow`, `v2ToggleActOp`; `web/app/home.js` — `v2ViewKey`: Working on and the ring read the operation, the page follows it (2 s) and toasts its end, Activity's row per operation, Alerts' "Waiting for your choice" bin first.
- `src/orchestrator/health/health.ts` — `agentHealth`, `aiSourceHealth`, `doctorLint`: the live health check and OpenClaw config lint.
- `src/orchestrator/health/posture.ts` — `computePosture`, `runPostureSweep`, `measureAgentDisks`: the daily security and disk posture.
- `src/orchestrator/health/eventLabels.ts` — `eventLabel`: plain words for event names.
- `src/orchestrator/usage/tokenWatch.ts` — `runTokenWatch`: loop incidents (see costs below).
- `src/orchestrator/health/healthChecks.ts` — `createHealthChecks`, `HealthChecks`, `check`, `posture`, `timeline`, `feed`, `limitsCheck`, `swapSeen`, `driftSeen`, `lastLimitsCheck`, `diskSweep`, `firstCheck`, `everyCheck`: the health, logs and events service (HB-0808), built once in `registerRoutes` and on the route context as `ctx.health`: the live health check, the posture against the owner's last snapshot, an agent's Setup log and Activity, the limits check (at the start, every ten minutes, and for one agent after a start or wake: `clearPinsWhenUp` in `src/orchestrator/lifecycle/afterStart.ts`; the two timers end with `stop()`) and each agent's storage (`diskSweep`, run daily by `src/index.ts`).
- `src/api/machine/healthRoutes.ts` — `registerHealthRoutes`, `'/healthz'`, `'/v1/agents/:id/health'`, `'/v1/agents/:id/logs'`, `'/v1/agents/:id/events'`, `'/v1/events'`, `'/v1/security/posture'`: health, logs, events and posture. The limits check and the daily storage measurement are the health service's (`src/orchestrator/health/healthChecks.ts` — `limitsCheck`, `lastLimitsCheck`, `diskSweep`), reached by `src/index.ts` and the tests through the handle `registerRoutes` returns (`services.health`; HB-1619: they were set on the Fastify instance here).
- `src/store/store.ts` — `agent_events`, `recordEvent`, `listEvents`, `posture_snapshots`: where it is stored.
- `web/app/panels.js` — `loadHealth`, `renderHealth`, `v2InlineHealth`; `web/app/connections.js` — `openLogs`, `openSetupLog`; `web/app/spend.js` — `openAudit`: health and logs on screen (an agent's Overview → Checks).
- `web/app/operations.js` — `v2CheckAllAgents`, `v2HealthProblems`, `v2PaintCheckAll`: Check all on the home screen (every running agent, results as Alerts and a line above the agents).
