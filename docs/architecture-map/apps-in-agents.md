# Architecture map: Apps in agents

Part of the architecture map: [docs/architecture-map.md](../architecture-map.md) says how to read it and lists every section's file.

## Apps in agents

The app record and operation completion are committed together by
`recordAppChange` in `src/orchestrator/apps/agentApps.ts`, inside the
reservation and before `installRelease` or `switchTo` in
`src/orchestrator/apps/apps.ts` discards recovery staging. A failed final
write follows the same recovery path as a failed runtime step (HB-1575).

A codebase with a `hatchabot.json`, installed into an agent (docs/apps-in-agents.md).

- `src/orchestrator/apps/apps.ts` — `parseManifest`, `parseSource`, `repoFor`, `resolveRelease`: the manifest and the source, read on the host (a folder, or a git address mirrored beside the database).
- `src/orchestrator/apps/apps.ts` — `installRelease`, `mergeConfig`, `appChat`, `syncTasks`, `taskTransitionPending`, `readTaskOrigins`, `writeTaskOrigins`, `switchTo`, `removeTasks`, `clearStaging`: inside the agent (releases under `~/.openclaw/apps/<app>/`, its config, its tests before the switch, its scheduled commands). Task replacement records a durable transition on the volume, stages jobs disabled, and verifies the old jobs are disabled before activating replacements; rollback and restart recovery preserve the original enabled states. Settled task ids keep their source manifests on the volume too, so a retry after the scheduler finished but before the app record was saved restores the right commands.
- `src/orchestrator/apps/appOperations.ts` — `resumeAppOperation`, `recoverAppOperation`, `appChoices`: an install, update or roll back cut off by a restart, or whose put-back failed (the `current` link, the staged config and the tasks compared with the record; held with "Use the new release" / "Go back to the previous one"). Its "Put its scheduled tasks back" tells a new release's folder that is gone from one that cannot be read (`releaseManifestState` in `src/orchestrator/apps/apps.ts`), and names a gone one's tasks by their kept record (`settledAppJobs`).
- `src/orchestrator/apps/apps.ts` — `outcome`; `src/api/data/appRoutes.ts` — `appFail`; `src/orchestrator/apps/agentApps.ts` — `appOpFailed`: how a failed change left the agent (`unchanged`, or `held` for a choice), which the page repeats.
- `src/api/data/appRoutes.ts` — `registerAppRoutes`, `'/v1/apps/inspect'`, `'/v1/agents/:id/app'`, `'/v1/agents/:id/app/update'`, `'/v1/agents/:id/app/rollback'`, `appTarget`, `appBody`, `InstallApp`, `UpdateApp`: the routes (machine owner only); each reads its body against its schema (a `values` that is not settings keeps its own words) and words the answer.
- `src/orchestrator/apps/appsAndSources.ts` — `createAppsAndSources`, `AppsAndSources`: the apps and data sources service (HB-0808), built once in `registerRoutes` and on the route context as `ctx.apps`, in two parts (`installed`, `dataSources`); no timer, so no `stop()`.
- `src/orchestrator/apps/agentApps.ts` — `createAgentApps`, `appDeps`, `appView`, `inspect`, `update`, `rollback`, `remove`, `appStillAsWas`: an app's install, update, roll back and stop as operations under the busy flag, each judged again once the agent is held (it changed while the release was fetched: refused as stale).
- `src/store/store.ts` — `agent_apps`, `getAgentApp`, `setAgentApp`: which app, source, commit and previous commit.
- `src/api/data/appRoutes.ts` — `'/v1/agents/:id/app/pending'`; `src/orchestrator/apps/agentApps.ts` — `savePending`, `runPendingApp`, `runPendingOnce`, `pendingRuns`, `installFromSource`, `manifestHere`: a new agent from a repo installs its app when provisioning finishes (`kickProvision` in `src/orchestrator/lifecycle/rebuildQueue.ts` and `resumeOperations` in `src/api/routes.ts` call it; one run per agent at a time; a request saved while one runs goes in after it; a direct install or Stop app retires a waiting one).
- `src/orchestrator/apps/appPending.ts` — `stashPendingSecrets`, `resolvePendingValues`, `dropAppPending`, `onePendingChange`: a waiting install's `secret` values live in the secret store, the row keeps only where; dropped once it goes in (only the request that ran: each saved request has its own `gen`), or on archive or delete; the archive writes ARCHIVED in the drop's own turn on the row (`dropAppPending`'s `inTurn`), so a save waiting behind it never saves onto the archived agent (HB-0627). `stashOldPendingSecrets` (at boot, before serving; `src/index.ts`) moves the plain-text secrets of rows written before v2.160.0.
- `src/orchestrator/apps/agentApps.ts` — `sharedAppConflicts`, `appAccountsOf`, `sharedConfigCheck`, `oneAppAtATime`, `appAccountLocks`: one copy of an app per account (409 unless `allowShared`), judged on the config it would run with (and the other copy's own config), one install per app and account at a time.
- `web/app/sheet.js` — `v2LoadApp`, `v2AppUpdate`, `v2AppRollback`, `openAppDlg`, `appRead`, `appConnPicked`, `appGo`: the agent page's App row and the "run an app from a repo" dialog.
- `src/cli.ts` — `app inspect`, `app install`, `app create`: the `hatchabot app …` commands (also update, rollback, status, remove); `appSourceArg`: a git address goes as typed, a folder is made absolute from where the command ran.
