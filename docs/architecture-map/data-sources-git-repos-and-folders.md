# Architecture map: Data sources: git repos and folders

Part of the architecture map: [docs/architecture-map.md](../architecture-map.md) says how to read it and lists every section's file.

## Data sources: git repos and folders

An agent's data sources are listed under "## Data sources" in its AGENTS.md, by
exact path. A **git repo** is never a mount of your disk: it is cloned onto the
agent's own volume at `/home/node/.openclaw/<name>` (`<name>` is the repo's
name by default). A public repo is cloned over https with no credentials and
pushing is disabled; a private or writable one uses a deploy key Hatchabot
generates, which you add to the repo. The clone is made at provision and
rebuild, and only when it is missing: after that, the agent updates it with
`git pull`. A **folder** is a live, read-only (or writable) view of a path on
the host.

- `src/orchestrator/apps/gitSource.ts` — `normalizeGitUrl`, `buildGitSyncScript`, `buildPublicGitSyncScript`: the accepted URL shapes, and the idempotent clone scripts for the private (deploy key) and public (https) cases. `hostKeyTrustLine`: the git host's SSH key is trusted on first sync only, never replaced. `probeGitSource`: the Test button's `git ls-remote` from this machine with the source's key (the key in a private temp dir for the one command), and its one-sentence answers.
- `src/api/data/appRoutes.ts` — `'/v1/agents/:id/data-sources/:dsId/check'`: the Test button. `src/orchestrator/apps/dataSources.ts` — `check`, `dataSourceChecks`: a folder checked here, a repo through `probeGitSource` (one check per repo at a time), a folder of an agent on a runner answered `remote`.
- `src/orchestrator/transfer/moves.ts` — `foldersStayHere`, `folders_stay_here`: the move-host refusal for an agent with folders.
- `web/app/connections.js` — `renderDataList`, `checkDataSource`, `showDeployKeyForSource`: the Data tab's rows (Make writable / Make read-only, where each lands, Test), and the deploy key box above the repo list.
- `src/orchestrator/apps/gitDataSources.ts` — `syncGitDataSources`, `datasource.git_synced`: where each repo is cloned during provisioning, and the event it logs (`datasource.git_sync_failed` carries git's own error).
- `src/orchestrator/apps/gitDataSources.ts` — `scrubRemovedDataSources`, `datasource.key_left`, `inGitAccessTurn`: a removed source's deploy key (with any .pub beside it) and its clone taken off the volume, and the key out of the secret store, retried at start, wake and rebuild until confirmed (`data_source_removals` in the store), never while a sync is writing a key (one at a time per agent); the script is `buildGitRemovalScript` in `src/orchestrator/apps/gitSource.ts`.
- `src/openclaw/workspace.ts` — `dataSourcesSection`, `DATA_SOURCES_HEADING`: the AGENTS.md section that tells the agent each path.
- `src/api/data/appRoutes.ts` — `registerAppRoutes`, `'/v1/agents/:id/data-sources'`, `'/v1/agents/:id/data-sources/:dsId'`, `AddDataSource`, `SetAccess`: add, change and remove a source (each route reads its body against its schema and words the answer; a change of access is checked and written there).
- `src/orchestrator/apps/dataSources.ts` — `createDataSources`, `add`, `remove`, `addingSources`, `SourceRefusal`: the rules of adding and removing (HB-0808, on the route context as `ctx.apps.dataSources`): the count limit, a folder for the machine's owner only and only on this machine, the name rules and clashes, a public repo cloned at once when the agent is up, a private one's deploy key; a name being added is held until its row is saved; a removed repo's scrub recorded before its row goes.
- `src/domain/sharePaths.ts` — `sharePathProblem`, `hostPathTargetProblem`: the folders of this machine that may never be shared (credentials, the database, Docker, the installation, a home folder whole) and the places inside an agent a folder mounted at its own path may not cover; asked when a folder is shared, adopted or imported, and again at every build (`buildRuntimeSpec`).
- `src/orchestrator/apps/dataSourceLimits.ts` — `MAX_DATA_SOURCES`, `folderMountNameProblem`, `RESERVED_GIT_MOUNT_NAMES`: the source count limit and destination rules shared by adding, importing and building. `src/orchestrator/apps/gitSource.ts` — `validGitMountName`, `assertMountName`: clone names checked before scripts run; removing a legacy reserved-name source cleans only its key.
- `web/app/connections.js` — `addGitSource`: the agent sheet's "add a repo" form.
- `docs/data-sources.md`: the design.
