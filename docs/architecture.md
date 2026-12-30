# Architecture

How the code is put together: the process, the layers and the rules the
tests hold it to, and every piece of state kept in memory. For where each
feature's code is, use `docs/architecture-map.md`. The counts are of
2026-11-23 and will drift.

## System shape

One Node 22 process (Fastify, run under `tsx`, no build step) serves the web
app and the `/v1` API, owns one SQLite database, and drives Docker. Agents
are OpenClaw containers, one per agent, each with its own volume. Other
machines ("runners") are reached through the same provider interface as the
local Docker.

## Boot order

`src/index.ts` exports `start(deps)`. Running the file starts the installed service. The returned handle’s `stop()` runs the same shutdown as a service signal.

1. take the instance lock and open the database;
2. build the runtime providers;
3. reconcile every agent's state with what Docker reports;
4. build sign-in services in `registerInstallSignIn` and pass them to `registerAuth`;
5. register routes (`registerRoutes`, which builds each feature's service
   once, leaves first, puts the ones other features call on the route
   context, and registers each feature's route file in turn; where two
   services need each other, the one built first reaches the other through
   a named port, `src/api/latePorts.ts`);
6. start timers (the services' timers start as each is built, and end in
   its `stop()`);
7. listen.

## Modules

The sizes on this page are v2.211.1's, to give the scale; nothing keeps them
current. 151k lines in `src/`, 529 files (at v2.190.0: 88k lines in 183 files;
the split added the services' interfaces and moved code out of one file into
many).

| Module | Size | Role |
|---|---|---|
| `src/orchestrator/` | 80k lines, 246 files in 30 folders | Use cases, a service per feature: lifecycle (create, edits, start, stop, sleep), provisioning (setup, rebuild, the runtime spec), the shared primitives (coordination: the reservation, operations), sources, usage and budgets, schedules, backups, transfer, apps, members, channels, console, machines, memory, Google and the rest |
| `src/api/` | 23k lines, 97 files in 8 folders | HTTP: a route file per feature, in the folder of its area (sign-in, console, agents, chat, data, usage, machine, ops), with auth and the console proxy; at the top `routes.ts`, which builds the services and registers the route files, its context, and what every folder shares: public access, trust, the request log |
| `src/store/` | 13k lines, 40 files | The database, 105 tables: the `Store` class (`store.ts`, about 550 methods), the parts that have a file of their own (accounts, members, usage, budgets and others), and the schema's numbered steps (`schemaVersion.ts`) |
| `src/providers/` | 9k lines | The `RuntimeProvider` interface and its capabilities; local Docker, mock, runner resolution; every docker CLI call the service makes itself (a runner's image install, a derived build, the image probe, since HB-1629; the runtime image build runs `scripts/build-runtime-image.sh`) |
| `src/mgmt/` | 3.3k lines | Management chat broker, its tools, and the coverage ledger |
| `src/openclaw/` | 3.3k lines | OpenClaw config commands, workspace files, skills |
| `src/ops/`, `src/channels/`, `src/domain/`, `src/config/`, `src/embedder/`, `src/secrets/` | 12k lines | Tailnet and upgrades, Telegram pool, types and state machine, settings catalog, embedding service, encrypted secrets |
| `src/cli.ts`, `src/doctor.ts` | 5.8k lines | The CLI (a client of the API) and install checks |

## Other parts

- **Web client:** `web/index.html`, 3k lines of markup and styles, and
  since HB-0811 its code in 34 classic scripts in `web/app/` (20k lines, about
  1,050 global functions and 320 `innerHTML` writes). No framework, no
  modules, no build. Elements name their event actions in data attributes
  (`data-on-click`, through `onAction()`); there are no inline handlers
  since HB-0810. Each file names what the others may use of it
  (`/* offers: … */`, about 260 names), and check-web fails any other
  use of another file's top-level name (HB-1625).
- **Lifecycle scripts:** 120 files in `scripts/` for install, upgrade
  with rollback, deploy, backup, release and the privacy checks.
- **Tests:** 632 test files in `test/`, plus a browser click-through
  (`scripts/ui-clickthrough.mjs`, its scenarios in `scripts/ui/`).

## Intended dependency direction

```
api  ->  orchestrator  ->  ops  ->  mgmt  ->  openclaw  ->  providers
     ->  embedder  ->  channels  ->  store  ->  domain, config, secrets, util
```

A folder may import any folder below it. The layer test counts type imports too.

`src/cli.ts` talks to the API over HTTP. `src/domain/` imports nothing
outward. Routes contain no SQL: all data access goes through `Store`.

## Design rules enforced by tests

- Agent state changes go through `src/domain/stateMachine.ts`.
- One operation per agent at a time: its reservation, with what it is for
  (`src/orchestrator/coordination/reservations.ts`; the busy flag,
  `src/orchestrator/coordination/busy.ts`, is its facade), plus
  per-agent and per-class queues (each a `keyedLock`, `src/util/queues.ts`).
- Every route is classified public or private
  (`src/api/publicRoutes.ts`).
- Every route that changes something has an entry in the manager's coverage
  ledger (`src/mgmt/coverage.ts`).
- Every `HATCHABOT_*` setting is in `src/config/envCatalog.ts`.
- The knowledge pack names only files and functions that exist
  (`test/knowledgePack.test.ts`).
- Secrets are encrypted at rest and never pass through a model.
- Since 2.191.0:
  - imports point only down the direction above (`test/layers.test.ts`);
  - no two folders of `src/orchestrator/` newly import each other: the pairs that do are listed and the list only shrinks (`test/orchestratorFolders.test.ts`, HB-1620); the shared primitives (`src/orchestrator/coordination/`: the reservation, durable operations, a confirmed stop, a wait for a container, the rebuilds refused at render, the compactions running now, the door policies last asserted, the name and slug a new agent may have) import no feature folder, and the builds (`src/orchestrator/provisioning/`: setup, rebuild, the runtime spec, the memory re-index) import no lifecycle;
  - `src/api/routes.ts` registers no route and `src/api/` casts no request
    body, both held at zero (`test/sizeRatchets.test.ts`);
  - `test/routeComposition.test.ts` checks the executable syntax in
    `src/api/routes.ts`. The synchronous builder constructs services and
    wires their callbacks. The test resolves direct calls inside those callbacks
    to catch feature decisions moved into a root-local helper. The HTTP registrar passes the completed graph's
    dependencies to functions imported from the modules that define them.
    Startup checks for cancellation after registration and before boot work.
    `test/wiringOrder.test.ts` exercises the factories to catch one calling
    a dependency during construction. A cycle uses a named port filled when
    its service is built and checked before registration (`src/api/latePorts.ts`).
    Startup and tests reach the services through the returned handle.
  - every Map or Set that outlives a request, and every keyed lock
    (`keyedLock`), coalescer (`coalescer`) and "newest wins" check
    (`revisions`), is listed below ("In-memory state, sorted") as a lock or
    a cache (`test/inMemoryState.test.ts`),
    and what a restart may not lose is in the store, with tests that
    restart in the middle
    (`test/holdsAcrossRestart.test.ts`);
  - each schema change is a numbered step that is never edited
    (`test/schemaVersion.test.ts`);
  - a path a file finds from its own place names a file that exists
    (`test/locationPaths.test.ts`);
  - a provider is its required members and ten named capabilities it has
    whole or not, which a caller asks for once (`provider.images?.…`), and
    the service starts the docker CLI itself only in `src/providers/` (the
    CLI and the doctor aside; the runtime image build runs
    `scripts/build-runtime-image.sh`, which runs docker): `RuntimeProvider`'s optional members and the docker spawns
    outside `src/providers/` are ceilings that only fall, 10 and 0 now
    (`test/sizeRatchets.test.ts`, HB-1629).

## Architecture follow-ups from the 2026-11-28 audit

Assessed at 2.194.0 (`f8bd5914`). These are outstanding design gaps and
acceptance criteria, not guarantees the code already meets. The HB numbers
refer to the private development backlog, which owns each item's current
status. Update this section as the related fixes land; keep partial fixes
distinct from completed work.

The single Node process, SQLite store and runtime-provider boundary remain
appropriate. The service extraction and shared reservations have improved
navigation and testing. The next work is to make mutation ordering, recovery
and resource ownership consistent across callers. A file split alone does
not establish those guarantees.

| Order | Follow-up and tracking | Required outcome and verification |
| --- | --- | --- |
| 1 | **Order every change to the same resource.** HB-1583 (older peer connect restores a revoked link), HB-1584 (older knock-door failure undoes a newer enable); related HB-1390, HB-1410, HB-1578. | Define which revision owns the desired change, its application and any rollback. All entrypoints that mutate the resource must share that rule. Commit peer graph changes atomically before asynchronous token work. Test two competing requests through different entrypoints, both completion orders and failure of either request; a later accepted change must survive older completion or rollback. |
| 2 | **Keep recovery durable through the final record write.** HB-1408, HB-1478, HB-1502, HB-1569, HB-1575. | Record owed work before skipping a busy agent or starting an external action. Keep its operation or hold until the result is persisted. Inject failure and restart between intent, external action, verification, final Store write and release. Recovery must distinguish an interrupted operation from an explicit user Stop. |
| 3 | **Distinguish desired state, applied state and machine identity.** HB-1579, HB-1580, HB-1572, HB-1570. | Usage follows the source actually running; deleting a budget does not erase an outstanding model restoration; runner image records belong to their machine; image comparison includes relevant build inputs. Test pending source switches, removed budgets and equal-version images with different inputs. |
| 4 | **Give external resources a lifecycle owner and isolate host failures.** HB-1387, HB-1209, HB-1503, HB-1474. | Dispose replaced providers and their tunnels, own subprocess shutdown, serialize shared gateway changes, and let independent hosts continue after one sweep fails. Test replacement, cancellation and a failing first host followed by a healthy host. |
| 5 | **Make installation recovery and environment interpretation consistent.** HB-0635, HB-1213, HB-1541, HB-1542, HB-1543, HB-1469. | Preserve a repair entrypoint across release-directory replacement; claim install destinations atomically and lock by physical directory identity. Test environment quoting, inherited values and supported service-manager semantics in sandboxed script fixtures. |

Done in v2.195.0: HB-1583 now commits mesh
changes in one synchronous Store transaction before token I/O. HB-1584 gives
the latest in-flight request ownership of rollback, using the settled baseline
rather than an overlapping request's optimistic value. Regression checks cover
later revocations through mesh, link and whole-list entrypoints, both request
completion orders, two failed enables, and a later disable. Other items in
row 1 remain open; these changes do not establish a general revision protocol.

Recovery progress in v2.196.0: HB-1478 keeps a
manager's tool-refresh restart in the store before stopping its container.
Its applied fingerprint and release of that obligation commit together;
an explicit Stop or host drain cancels it before Docker acts. HB-1502 brings
packing and final-record failures into export's recovery boundary, preserving
a visible Start instruction when the source cannot restart. HB-1575 commits
the app record and operation completion together while recovery staging still
exists, so a failed final write retains usable recovery choices. Regression
tests inject failures at these boundaries and reopen the database; they do
not establish a general crash-safe protocol for every operation. HB-1569
in row 2 remains open.

Settings delivery progress in v2.197.0: HB-1408
records an owed profile sync for busy running agents as well as free ones.
HB-1410 gives live deferred model changes and boot recovery one waiter per
agent, reading the latest durable request after waits. Replaced requests do
not consume newer choices, cancelled work is not recreated, and an older
refusal cannot undo a newer model choice. Rebuild waits leave the six recovery
slots available to other agents. Tests cover database reopen, failed writes,
real budget cancellation and profile/model updates competing for the same
reservation. Other ordering and applied-state issues in rows 1 and 3 remain
separate follow-ups.

Live-test follow-ups in v2.195.0: HB-1585 now applies the app's
script policy on every listener, preserving explicit page policies and the
proxied console. HB-1586 and HB-1587 update browser acceptance checks to inspect
Chromium's actual process users and use a browser session for the sign-in panel.
Missing sign-in prerequisites produce a skip. HB-1588 now preserves bounded,
redacted command evidence before cleanup, but the skills runtime failure remains
open until that evidence identifies its cause. These changes have local
regression coverage; console, browser and skills still need live reruns after
deployment. Keep harness fixes separate from proof that the runtime passes.

Two qualifications matter when tracking completion: HB-1387 is a leak of
the old cached provider and tunnels; a changed address already selects a
new provider. HB-1264's restart-loss case already has durable knock-door
holds; its remaining stopped-agent apply/visibility behavior is separate.

For the web client, consolidate request deadlines, dialog baseline revisions
and stale-response handling as HB-1535, HB-1536 and HB-1578 are fixed. Keep
phone-flow clickthrough coverage and test the returned state against the
persisted state. Loading an inspector file must also preserve the visible
file area's geometry, with temporary sizing released only by the request
that still owns the view (HB-1593). A framework migration is not required
for these fixes.

Passing the existing suite does not close these follow-ups: the audit's two
new concurrency reproductions succeeded while the full suite passed. Add
cross-entrypoint interleavings and restart tests alongside each fix, then
use the live-test process for real provider and platform behavior. Dependency
layer checks constrain imports but do not prove that every same-layer
dependency is acyclic. The kit scan also reported eight partially parsed
files; a clean result does not mean complete syntax coverage.

## In-memory state, sorted (HB-0809)

Every Map and Set that outlives a request, in the routes' closure, the
services and the modules (a fixed list of words, such as `RESERVED_ENV_EXACT`,
is not state and is not here), and every keyed lock (`keyedLock`, a Map of
turns of its own), coalescer (`coalescer`, a Map of the runs under way),
"newest wins" check (`revisions`, a Map of each key's newest request),
guard of the work under way (`underWay`, a Map of the holds on each key),
run that goes round again (`rounds`, a Map of the runs and whether each was
asked again) and cache of reads (`cachedReads`, a Map of the reads kept):
each is a row under the name it is kept as. Each is one of three kinds:

- **Lock**: it orders, guards or carries work inside this process (a queue,
  a flag, a count of what is under way, a live connection, a value one step
  hands the next), and that work ends with the process.
- **Cache**: lost, it is worked out again: a reading is read again, a count
  starts again from zero, a line said once is said once more.
- **Hold**: lost at a restart, something stays wrong until another step puts
  it right.

**No hold is in memory.** The six that were are in the store or made up for
at the start:

| Was in memory | What a restart lost | Where it is now |
| --- | --- | --- |
| `modelWaitsImage` (`lifecycle/classChanges.ts`) | The list counted the agent as still on an old model until its rebuild, though its model only waited for an image. | Stored with the class's write: `agent_holds`, `model-waits-image` (`modelWaitingForImage`). Cleared by the next class written to it and by the rebuild that makes its new container. |
| The detach waiting behind `classEditsUnderWay` (`lifecycle/classChanges.ts`, HB-0820) | The agent stayed in a class it had drifted from, and the class's next edit wrote over its owner's choice. | Stored with the write that drifted it: `agent_holds`, `class-detach`. Decided by the same process once the edit is done, or by the next start. A refused decision blocks edits of that class. Startup restores the barrier before admission. The settings service retries failed writes and applies limits owed by account cleanup from its committed `class-limits` hold (HB-1819). |
| The write a `modelApplies` queue still owed (`lifecycle/modelRuntime.ts`) | A model stored and not yet on its runtime waited for a rebuild, shown as pending. | Asked for in the store: `agent_holds`, `model-apply`, with the model where the caller passes `apply` to `Store.setAgentModel` (the model route, a class change, the budget), and when it is queued otherwise. The next process serves the asks it finds (`applyOwed`). |
| The run `budgetSyncs` still owed (`lifecycle/memoryLimits.ts`) | An agent busy or being rebuilt when its cap moved kept the old budget in its AGENTS.md until its next start, wake, rebuild or change of cap. | Not stored: nothing has to say which agents were owed. The next process tells every running agent its budget once (`tellRunning`), and a section that says the cap is left as it is. |
| `embedToIndex` (`src/orchestrator/provisioning/memoryIndex.ts`) | A build that changed the memory search engine and was resumed after a restart skipped its re-index: memory search stayed paused. | Stored when the build's container is accepted: `agent_holds`, `embed-reindex`, until the re-index step has ended. |
| `skipPoolOnce` (`src/orchestrator/provisioning/setup.ts`) | A new agent whose owner declined a pool bot, cut off before its setup had parked it for a token: its Retry leased a pool bot. | Stored with the agent's row: `agent_holds`, `skip-pool`, until the step is parked or has its bot. |

A hold that would change an agent is taken up by the process after the one
that kept it, or not at all. A release from before `agent_holds` (v2.190.0 and older) neither
serves nor clears the table, nor does a release a kind of hold is newer
than, so a rollback leaves its time beside the database
(`<database>.rolled-back`, written by `scripts/upgrade.sh`,
`scripts/deploy-release.sh` and `scripts/restart.sh`, and only when the
release being left really started: `left_ran`) and the next start of
a release that reads the note lets go of the holds kept before it that would
change an agent if served (a model to put on, a class to leave, a budget's
pause), before anything reads one; facts, refusals, watches with their own
clocks and harmless work stay, and so does every hold kept after it
(`HOLDS_AFTER_ROLLBACK` in `src/store/rollbackMark.ts` places each kind,
HB-0840). Each release lets go only of the kinds it knows, so the note
stays while a hold of a kind it does not know, kept before the note, is
there: the later release that knows it lets go of it. The release being left runs on until the restart back stops it,
so a note written while a process ran gets the time that process stops
(`restampRollbackMark`). A new kind of hold is placed there, drop or keep;
one is retired only by deleting its rows, at each start, or it stays placed:
its rows left unknown keep the note for good (test/rollbackMark.test.ts
holds every released kind, HB-1455).

The sign-in lockout (failed sign-ins, and the lockouts that double) is in
the store as well, by the owner's choice (HB-0836): `failures` and
`strikes` (`src/api/signIn/auth.ts`) are this process's copy of counts kept in
`rate_hits`, the consult limit's table, and read back at the start, so a
restart no longer gives a locked-out guesser ten more tries. A count is
kept once it refuses, written once as its limit's misses, so a flood of
made-up names, each missed once, writes nothing, and each bucket kept costs
a window's misses; a forwarded-for address, which a peer that reaches the
listener for `tailscale serve` can make up, is never kept (the account's count and the public address's carry the
rule). A name typed at sign-in that is nobody's account is kept as one expiry row
while the store holds fewer than 5,000 such locks, and past that in
memory only (HB-1240): an account's count is always kept, so no flood of
made-up names makes a restart forget a real lockout, and below the bound a
restart does not tell which names are accounts. Both retain their expiry when the sign-in limit changes across restart. After memory eviction, a sign-in checks the saved name lock. The table is pruned by time
once a minute, by an index (step 114).
Recovering an account clears its password and second-factor counts and
their strikes. The other
limits counted in memory (recovery messages, new-device notices, the public
address's per-minute ceiling, pushes to the owner's phone, the manager's
searches) stay there: a restart gives at most one more of each, which opens
no door.

Three things that are not Maps were found with them and fixed in the same
change. A class edit's records (the class's row and every member's) are one
transaction, where each was its own and a kill between two left the class
and its members disagreeing (`writeClassEdit`). What follows an edit's
records, each member's container, is covered by the asks above, the limits
check and `tellRunning`. And a container stopped so its bot can be handed
on owes its rebuild on its record from that moment (`owedAfterHandover`,
HB-0830), where a restart before the rebuild was queued left a stopped agent
whose Start ran the old container on a bot it had given back. A new agent's
row, its "no Telegram" and its "no pool bot" are one transaction too.

At startup, `RECOVERY_AT_START` in
`src/orchestrator/lifecycle/operationsResume.ts` maps each operation and
agent hold to its restart rule or the reason its feature keeps it. TypeScript
requires a row for every kind this release writes. A kind written by a newer
release gets the generic interrupted outcome even when it was queued.
The image service compares the candidate and default tags. A refused claim or
result write leaves the row eligible for the retry timer. Settling a historical
build keeps a newer build's live admission guard in effect.

A tracked rebuild records its predecessor's Docker ID before replacement and
labels the new container with the operation revision. It verifies gateway
health, revision and ID, then addresses credential sync and the hook by that ID.
A matching predecessor can be restored. Any other container leaves the rebuild
owed and the operation failed. Try again creates a replacement on the saved volume.

After-start rechecks the owed hook after waiting for health. The tracked rebuild
owns the hook while the agent is rebuilding, and consumes its due timestamp in
the transaction that records the attempt. A saved hook completion survives a
later write failure. With an unknown result, recovery runs the idempotent hook
again once on the verified replacement. A reinstated budget pause stops that
container. Reconcile leaves unfinished rebuilds to the worker or retry timer.
Agent state and verified outcome commit together. A requested conversation
recovery stays pending through transcript staging and launch. An operation-keyed
receipt on the volume identifies the detached worker if its reply is lost.

A budget resume carries the authorizing pause's month, scope and revision.
A move records the destination's closure for its move id and preflight account,
including its boot id and monotonic deadline. Recovery verifies the exported
source is stopped before polling, including moves recorded by older releases.
A new process revalidates unfinished starts. First admission consumes the
destination's preflight offer transactionally. If its receipt was pruned,
the source stays held. An owner who has blocked further deliveries can
confirm that separately in Alerts. A requested
start remains pending until Docker reports a definite result. The verified start
has a pending after-start handoff until the consumer returns. Once acknowledged,
another recovery preserves a later Stop.

How the next process takes these up: what needs only the store is done as
the agent settings service is built (`createAgentSettings`: a detach left to
be decided), so before any request; what needs a machine is done by
`AgentSettings.resume()`, which the boot runs once the operations the last
process left are settled (`resumeOperations` in `src/api/routes.ts`). It
waits a little for a container the record says is running: after a restart
of the whole machine Docker may not have started it yet, and a write asked
then would read as refused (`containerUp`). A resumed rebuild reads its own
(`reindexMemoryIfSwitched`).
`test/holdsAcrossRestart.test.ts` restarts in the middle of each, and
`test/inMemoryState.test.ts` holds the tables below to the code: a Map or
Set that outlives a request and has no row fails it, as does a row whose
state is gone or whose kind is not a lock or a cache.

What a Start owes after it (HB-0833), a saved operator profile's push
(HB-0834), a budget's pause (HB-0835) and the watch for a first message
(HB-0838) are now made up for at the next start, and the start's pass waits
for each agent's own operations only (HB-0839). An AI source's new default
is asked for in the store for each ticked agent, with the writes, and a bulk
switch's "recover after" is kept on its rebuild's operation (HB-0832); a
budget's cheaper model refused at the start is put back as the pass puts
one back (a source switched since leaves it; a follower is held on the
default it followed; a model written for it since is not undone), and the
switch dropped (HB-1404). What is left open is in the backlog: a hold kept by a
release that was rolled back is taken up when it is installed again
(HB-0840).

**The agent settings service** (`src/orchestrator/lifecycle/`)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `modelApplies` | `modelRuntime.ts` | lock | Nothing: a write it still owed is asked for in the store (above). |
| `modelWaits` | `modelRuntime.ts` | lock | The background waiters for busy agents (a `coalescer`: a newer ask joins the waiter and replaces the ask it serves); pending work stays in `agent_holds` as `model-apply`. Shutdown cancels the waits, and `applyOwed` reads the current requests after restart. |
| `limitApplies` | `memoryLimits.ts` | lock | Nothing: the limits are in the store, and the limits check puts them back on a container at the start and every ten minutes. Not re-entrant: a nested ask is refused (`LimitsTurnNested`). |
| `budgetSyncs` | `memoryLimits.ts` | lock | Nothing: a run it still owed is made up for by `tellRunning` (above). Its runs are `rounds`: an ask made while one runs is one more round of it. |
| `budgetWaits` | `memoryLimits.ts` | lock | Nothing: the timers of the waits for a busy agent, which `stop()` ends. |
| `classQueues` | `classChanges.ts` | lock | Nothing. An edit's records are written whole or not at all. |
| `classEditsUnderWay` | `classChanges.ts` | lock | Nothing: the detach it holds back is in the store (above). |
| `retryUnderWay` | `classChanges.ts` | lock | One retry pass, including its deferred container updates. Startup reads the stored holds again. |
| `refusedDetaches` | `classChanges.ts` | lock | Blocks edits of a class whose detach write failed during startup or after a live edit. The next start rebuilds this lock from the agent’s stored `class-detach` hold if the write still fails. |
| `detachWaits` | `classChanges.ts` | lock | Nothing: how many such decisions an agent still waits for (an `underWay`, counted; each wait lets go of its own as its decision is made); its stored mark goes with the last. |
| `classWrote` | `classChanges.ts` | cache | Nothing: read only by a join retrying inside one request. |
| `sourceHolds` | `sourceHolds.ts` | lock | Nothing: the switch that held the source ends with the process (an `underWay`, counted per source). |

The AI sources service (`src/orchestrator/sources/aiSources.ts`, HB-0808)
has no Map or Set of its own: it reads `sourceHolds` through
`withSourceHold`, and a recovery it chains after a switch's rebuild takes
its place in `recovering`, the memory service's (below), through
`recoverAfterRebuild`.

**The channels service** (`src/orchestrator/channels/`)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `botNameCache` | `chatBots.ts` | cache | Nothing: a Telegram bot's display name is asked of Telegram again. |
| `channelRechecks` | `chatBots.ts` | lock | Nothing: one re-check of an agent's channels at a time (an `underWay`); the re-check it held ends with the process. |
| `knockCache` | `knocks.ts` | cache | Nothing: the knocks are read from the container again. |
| `knockReads` | `knocks.ts` | lock | Nothing: the read of an agent's knocks under way (a `coalescer`), shared by the callers that miss `knockCache` meanwhile; a read that a forget disowned does not fill the cache; it ends with the process. |
| `announcedPairings` | `knocks.ts` | cache | A knock still waiting is pushed to the owner's phone once more by the next sweep. Kept for an agent the sweep did not read (down, or its app unread), or whose owner's manager could not be pushed to, until it is deleted, so only a restart tells a knock twice. |
| `pairingSweeping` | `knocks.ts` | lock | Nothing: the sweep under way, one at a time (an `underWay`); the next starts a minute after the start. |
| `knockChanges` | `pairingChanges.ts` | lock | Latest in-flight knock-setting request owns rollback; removed on completion. A restart ends the requests, while the setting stays in the Store (HB-1584). |

A Slack or Discord bot name still owed is kept in its channel's settings
(`pendingName`) and a Telegram pool bot's in the pool's table, so the name
retry's timer loses nothing. An agent stopped for a bot handover owes its
rebuild on its record (`owedAfterHandover`, HB-0830, above). Not a Map: the
watcher that claims a person's first message (`claimFirstContact`, started
by a setup that finishes, an import, the Telegram attach, a join and a
reopened door) runs in memory for its window, and is kept in the store
while it runs (`agent_holds`, `first-contact`; a join as its
`pending-joins`), with what its window needs that the window's row does
not say: the ids it never claims, when it first opened, and the up-time it
had left, which does not run while the agent is down. The next start
watches each one again for that time (`resumeFirstContacts`, and
`resumePendingJoins` for a join, HB-0838), not a fresh half hour; only a
join kept by an older release, before it kept its time, has its whole
half hour again. One whose time ran out meanwhile has its window closed and
is not opened again, so someone who wrote then is not let in; a join's
owner is told so, once: that its time ran out while Hatchabot was not
watching for their message, and how to let them in (under Alerts, where
their message waits only if the agent shows it there, or with Let them in
again), or, when its window had ended while Hatchabot ran (its time up,
or given up as the agent moved or failed) and the restart cut off the
watch's own word, that it was never messaged, or, when its window had
passed someone over, that no message from them was let in. The next sweep puts the door
back to rest (`restDoor`).

**The backups service** (`src/orchestrator/backups/`, HB-0808) has no Map
or Set of its own. Its one timer, the drill schedule's fifteen-minute check
(`restoreDrills.ts`), ends with `stop()`; a schedule missed by a restart is
checked again a quarter of an hour after the start. A snapshot taken or
restored waits in the agent's core-files turn, which is `agentsMdTurns`
(the agent files service's, below). Whether a backup or
a drill is running is a plain variable in `backupFiles.ts` and `drills.ts`
(`runState`), not a Map, and so are the read of the backup folder going on
for a page and the one waiting for it to end (`backupFolder.ts`): a restart
begins with neither. A Back up now or a drill cut off by a restart is
failed at the start (its `backup-run` or `restore-drill` operation), and
the set's lock and `backup-status.json` say the rest. A restore, from a set
or a snapshot, holds the busy flag only while it runs; it is an operation on
disk, finished, undone or held at the start (`resumeBackupRestore`,
`resumeSnapshotRestore`).

**The apps and data sources service** (`src/orchestrator/apps/`, HB-0808)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `appAccountLocks` | `agentApps.ts` | lock | Nothing: installs and updates of one app on one account, one at a time. Each is an operation on disk (`app-install`, `app-update`), settled or held at the start (`appOperations.ts`). |
| `pendingRuns` | `agentApps.ts` | lock | Nothing: one run of a waiting install per agent, and one more wanted (a `rounds`). The request waits in the store (`agent_app_pending`), and the start runs it (`resumeOperations`). |
| `mirrorTurns` | `apps.ts` | lock | Nothing: one clone or fetch of a git address's mirror at a time. A clone goes to a folder of its own and is moved into place whole, so one cut off leaves no mirror, and the next read clones again; a folder an earlier release left half cloned fails its fetch and is cloned again in the same turn. |
| `addingSources` | `dataSources.ts` | lock | Nothing: a name held from the clash check to its row (an `underWay`, held under the agent and under the name). A private repo's key saved with no row after it is a secret no source names. |
| `dataSourceChecks` | `dataSources.ts` | lock | Nothing: one Test of a repo at a time (an `underWay`); a check changes nothing. |

It has no timer, so no `stop()`. A public repo cloned at once, and the
AGENTS.md sync after a removal, run under the busy flag in the background, as
before; a clone cut off is made at the next rebuild, and a removal's scrub is
recorded before its row goes (`data_source_removals`), retried at the next
start, wake or rebuild.

**The console and browser panel service** (`src/orchestrator/console/`, HB-0808)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `pendingConsoleSessions` | `consoleGate.ts` | lock | Nothing: the console requests and handshakes under way, each with the browser session a sign-out ends; the gate's stop ends the handshakes with the open sockets (HB-1698); a request still being prepared sees the gate stopped and is refused, and one the gateway is answering finishes in the stop's drain. |
| `open` | `consoleSockets.ts` | lock | The open console sockets, which close with the process; a browser opens its console again. |
| `panelAccess`, `pendingPanelOpens` | `signInPanels.ts` | lock | The open sign-in panels and the opens under way, with what let each in; they close with the process. |
| `#pending`, `#byId`, `#byAgent`, `#stepTurns`, `#stepping`, `#pumping` | `browserPanel.ts` | lock | The open panels, each one's Back or Forward under way (`#stepTurns`, a `revisions()`: a reply to an older step does nothing; `#stepping`, an `underWay`: one at a time), and the frame each is sending, one at a time (`#pumping`, an `underWay`). |

Its three timers end with `stop()`: the open sockets' sweep and the panels'
sweep (every 30 seconds, also under the tests, as before) and the browsers'
sweep (every minute, `HATCHABOT_BROWSER_SWEEP_MS`; off under the tests, as
before). The first two also end when the app closes, as they did; the
browsers' was never cleared before. What a guest's console visits leave in
the timeline (`#last`, `#names`, `api/console/guestConsoleLog.ts`, below) is kept by
the console's routes (`src/api/console/consoleRoutes.ts`). `ConsoleAccess`
(`consoleAccess.ts`, below) is built by the gate, one per process; its own
sweep of guests' consoles ends by itself once none is open.

**The machines service** (`src/orchestrator/machines/`, HB-0808)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `imageCopies` | `imageInstalls.ts` | cache | The bytes copied so far, and the stop of the copy under way (its `AbortController`, which Remove anyway aborts: `stop`, HB-1254). The copy is an operation on disk: "interrupted: Install again"; a restart ends its docker with it. |
| `statsCache` | `resources.ts` | cache | Nothing: read again (a `cachedReads`, three seconds from each sample's answer). |
| `buildLogs` | `runtimeImages.ts` | cache | The latest accepted derived build and its writer per image. A restart loses the live output window. The row keeps the build ID and outcome, and the file keeps the saved log. A Rebuild of a record that is not this machine's keeps what it builds, and its outcome, here alone until its finish writes the row: a restart loses that build, and the row stays as it was (HB-1572). |
| `localTagsRead` | `runtimeImages.ts` | cache | This machine's tags of the fleet's repository, for GET /v1/images to say whether a derived image's record whose machine is not known is on this machine (a `cachedReads` with one key, kept five minutes, or until a derived build here ends or a record is forgotten; HB-1572 review 1). Lost, it is read again; kept stale, a list says "not on this machine" of a tag that came since, or leaves it out, for those minutes. |
| `buildingImages` | `runtimeImages.ts` | lock | Nothing: one build of a derived image at a time (an `underWay`). A build cut off is marked failed as the service is built (`failInterruptedImageBuilds`, the same boot step as before, now in `createRuntimeImages`). |
| `distTagsRead` | `runtimeImages.ts` | lock | Nothing: the npm dist-tags read under way, which everyone asking meanwhile shares (a `coalescer` with one key, HB-0905). |
| `recipeBuilds` | `imageRecipe.ts` | lock | Nothing: local derived builds and deletions share their tag’s turn with recipe builds; one build of a recipe's tag at a time on each machine (a move's, an import's), as each builds to the tag's one check name in that machine's docker (HB-1322). A restart has none running. |
| `recipeMachines` | `imageRecipe.ts` | cache | Nothing: each machine's number for `recipeBuilds`, by its provider, given again as each is first asked. |
| `machinesHere` | `imageRecipe.ts` | cache | Nothing: the numbers of the machines whose tag turns were asked for as this machine's, which `recipeBuilds`' `nests` reads for the lock-order check of the tests (this machine's turn of a tag before a runner's); given again as each is asked. |
| `tagLocksByInstall` | `imageTagTurns.ts` | lock | Nothing: each install's image tag locks and daemon map (the rows below), by its Store (`imageTagsOf`, made the first time they are asked for): one Store per process in the service, so one set; two installs in one test process two, and one's stop refuses none of the other's. A WeakMap: a Store let go takes its set with it. |
| `imageClaims`, `claimRecords` | `imageTagTurns.ts` | lock | Nothing: an install's (`makeImageTags`) daemon and tag build claims (a `keyedLock`, taken try-once or waited for with a signal) and what holds it, its stage name and its own time limit (a `coalescer`'s `about`, kept with the claim's run and gone as it settles; one holder per key, so nothing joins) (design S91). A producer cut off by a restart publishes nothing: only the process that staged an image names it. The machines service's stop refuses every waiter and every later take of its install's (`close`); its start lets them in again (`open`). Built for the writers that move onto it in streams B2–B4; none takes it yet. |
| `imageTurns` | `imageTagTurns.ts` | lock | Nothing: an install's (`makeImageTags`) daemon and tag publish turns (a `keyedLock`), held for a few docker reads, one `docker tag` and one store transaction (`publishTag`); bounded waits that a signal ends; closed and opened with the claims. What a restart may not lose is in the store (`agent_holds` kind `pending-image`). |
| `daemonIds` | `imageTagTurns.ts` | cache | Nothing: an install's (`makeImageTags`) host rows' last answer to `docker info`'s ID, asked again every time and kept only for a row that does not answer now (`daemonOf`); after a restart a row that does not answer has none until it does, and a publication through it is refused. |
| `derivedHalt` | `runtimeImages.ts` | lock | Nothing: the stop of every derived build under way (one `AbortController` for the builds started since the last `stop()`, which aborts it and makes the next), for `stop()` to end each with its process group. After a stop the restart has none running; after a crash or a SIGKILL, docker's own group can outlive the service (under launchd at least), and is not ended. Either way the start marks one cut off failed (`failInterruptedImageBuilds`), unless its image had taken its tag: it is READY as soon as that is done, not once its log has closed (HB-1292). |

Not Maps: the base build's state (`baseBuild`) and the npm dist-tags read
within the hour (`distTagsCache`; the read under way, `distTagsRead`, is in
the table above) are plain variables in `runtimeImages.ts`;
a base build cut off by a restart is not resumed, as before, and its log
stays on disk. A default one is on disk while it runs (a `base-build`
operation), so one cut off is said at the next start: on the Activity list
and as the last base build, with where its candidate is, or that it is the
default, when docker says the default's tag names it already (HB-1255). The base build's ceiling (`HATCHABOT_BASE_BUILD_TIMEOUT_MS`,
90 minutes, `unref()`'d, started with each build as before) ends with the
build or with `stop()`. A runner's removal holds `removingHosts` (the host
providers', `machines/hostProviders.ts`, below; an `underWay` by host) through `beginRemoval`,
which hands back what lets it go, and forgets their `remoteProviderCache` entries and the memory search service's
`runnerEmbedders` entry for it (`forget`).

**The members, invites and web chat service** (`src/orchestrator/members/`,
HB-0808) has no Map or Set of its own and no timer, so no `stop()`. Who is
a member, who may chat on the web, an invite and whether it is spent, the
app a member joined with and the windows for a first message are all in the
store (`memberships`, `member_identities`, `invites`, `pairing_windows`). A
chat-app join holds the agent's busy flag only while it runs (the route
takes it after the sign-in's wait and lets go when it answers). The watch
for a first message that a join or a reopened door starts, and the half
hour a Telegram invite holds the door for a knock, are `claim.ts`'s timers
(`claimFirstContact`, `holdDoorForKnocks`), started as before; the first is
kept in the store while it runs and watched again at the next start
(HB-0838, above).

**The usage and budgets service** (`src/orchestrator/usage/`, HB-0808)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `capRetryAt` | `usageSampler.ts` | cache | A context cap whose write was refused (a hand edit, a busy gateway) is tried once more, sooner than its six hours. The cap is in the store. |
| `usageSampling` | `usageSampler.ts` | lock | Nothing: the usage pass under way, which a pass asked for meanwhile shares (a `coalescer` with one key); the next interval samples again. |
| `costCache` | `usageReadings.ts` | cache | Nothing: the cost badges are worked out again from the stored profiles. |
| `budgetPassing` | `monthlyBudgets.ts` | lock | Nothing: the budget passes, one at a time in the order asked, each its own (a `keyedLock` with one key); the next usage pass asks again. |
| `replySweeping` | `monthlyBudgets.ts` | lock | Nothing: the paused replies' sweep under way, one at a time (an `underWay`); the next minute sweeps again. |

Not a Map: when the last usage pass ended (`usageSampledAt`, a plain
variable; the passes under way are in the table above); after a restart the
Usage page shows no last pass until the first, as before. What a budget pass decided is
in the store (`budget_pauses`); the cheaper model it switches to, and the
agent's own model it puts back, are asked for with the write (`apply`,
above), and at the start `AgentSettings.resume()` tells every running agent
its memory budget. A pause cut off between the stop and its record is
HB-0835. Its three timers, each `unref()`'d and off under VITEST as before,
end with `stop()`: the usage pass's first run (90 seconds after the start)
and its interval (`HATCHABOT_USAGE_SAMPLE_MS`, ten minutes; 0 turns it off),
and the paused replies' sweep (every minute). None was cleared at shutdown
before.

**The schedules service** (`src/orchestrator/schedules/`, HB-0808)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `quickTried` | `sweeps.ts` | cache | A task the quick pass could not re-point is tried once more at its first pass after the start. |
| `quickRunning` | `sweeps.ts` | lock | Nothing: the quick pass under way, one at a time (an `underWay`); the next interval passes again. |
| `triggerApplies` | `triggers.ts` | lock | Nothing: one write of the permission at a time. A permission not written leaves a rebuild owed on the record, made before the write. |

The tasks themselves are in each agent's gateway, on its volume; which are
told on the owner's phone, the run last told, and which of them run once (OpenClaw
deletes those when they have run) are in the store
(`cron_notes`), and the tasks made quiet until the owner can be reached are
too (`cron_quieted`), both the mark store's (`src/store/cronMarkStore.ts`).
A run is marked told before its note goes, by one statement that marks it
only while no one has told it (or a later run), so a restart in between
tells nothing twice; and the repair pass marks a task quiet before it makes
it quiet, so a restart in between leaves it remembered. A task made quiet
as it is created is marked only after its add returns. One whose add was
sent quiet and cut off is marked if it is found there quiet: a template's
task at its retry (its parked entry keeps `sentQuiet`), the model review and
a task added in Tasks looked for at once; a quiet task found otherwise may
be quiet on purpose, and is never marked (HB-1660). Its three timers end with `stop()`, and
start as they did, off under the tests: the full pass three minutes after the
start and then every 24 hours, the quick one every `CRON_QUICK_CHECK_MS`
(five minutes), each `unref()`'d. A full pass a restart cut off is run again
three minutes after the start, as before. The quick pass gives the adopts
still waiting for their agent (`finishDeferredAdopts`, the moves, import
and export service's, with `adoptRan` and `adoptLastTry`) their turn first. A template's tasks parked at
import are the store's (`getPendingSchedules`), added by schedules/templateTasks.ts.

**The Google connections and access service** (`src/orchestrator/google/`, HB-0808)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `connectionsDeleting` | `connectionVault.ts` | lock | Nothing: the connections whose delete is under way, which an attach refuses (an `underWay`, a hold per removal). The removal is recorded on every agent that holds it before anything is deleted, and a start, wake or rebuild finishes it. |
| `accessVerifies` | `accessChecks.ts` | lock | Nothing: one Verify now per agent at a time (an `underWay`). |
| `secretRetries` | `clientSecretDelivery.ts` | cache | The back-off of an agent whose import of a new client secret keeps failing: tried once more, sooner. What is owed is in the store (`connectionsOwedClientSecret`). |
| `secretPassRunning` | `clientSecretDelivery.ts` | lock | Nothing: the client-secret pass under way, one at a time (an `underWay`); what is owed is in the store, and the next pass takes it up. |
| `noSendPassRunning` | `noSendPass.ts` | lock | Nothing: the "no send" pass under way, one at a time (an `underWay`); the accounts attached with it are in the store (`attachmentsWithNoSend`), and the first pass after the start asks for each. |
| `noSendFailing` | `noSendPass.ts` | cache | Why "no send" could not be put in place in an agent, as last logged: said once while it lasts. After a restart it is logged once more. |
| `cleanupPassRunning` | `connectionVault.ts` | lock | Nothing: the vault's pass under way, one at a time (an `underWay`); the cleanups owed are in the store (`connectionCleanups`), and the next pass tries them. |
| `grantChain` | `googleConnections.ts` | lock | Nothing: the installation's Google grant turn (`withGoogleGrantTurn`), a `keyedLock` with one key: a link's code exchange and save, and a revoke with the judging before it, one at a time across every account, so a revoke never ends another account's consent made while it was on its way. A link cut off is begun again with Connect, and a revoke cut off is the vault's pass's to try again. |

The client-secret pass under way (`secretPassRunning`) and the vault's
pass under way (`cleanupPassRunning`, `connectionVault.ts`) are one pass
at a time each (an `underWay`, in the table above). The consent round-trip's states are one
`OAuthStateJar` (`#jar`, `googleConnections.ts`, below), made as the
service is built: a consent under way when the process ends is begun again
with Connect. The pass's timer (every ten minutes, `unref()`'d, off under
VITEST or NODE_ENV=test as before) starts as the service is built and ends
with `stop()`; it was never cleared at shutdown before. The vault's pass
(`retryCleanups`) has a timer of its own on the same terms, and runs once
as the service is built too: a deleted connection's token still to end is
a row in the store (`connection_cleanups`, put in the connection's place
in one transaction, `retireConnection`), so what a failure or a restart
left is tried again from there (HB-0901). So is the token a reconnect with
another Google Cloud project's client replaced, when Google did not
confirm its revoke (`<ref>/replaced/<n>`, `recordConnectionCleanup`,
HB-1396). A revoke Google has not confirmed seven days after the delete
(`REVOKE_TRIED_FOR_DAYS`, read from the row's `created_at`), and over at
least a day of tries at the pass's pace (`REVOKE_TRIES_AT_LEAST`, the
row's `tries`), is given up: the token is deleted, and the row stays as a
notice (`given_up_at`) that the Connections page lists until its owner
marks it done (`DELETE /v1/connections/ending/:id`, HB-1336); the owner is
also told on their chat app to remove the access by hand
(`connection.revoke_given_up`, HB-1203). A row whose account was removed
meanwhile (`REMOVED_OWNER`) goes instead, with nobody told.

**The agent lifecycle service** (`src/orchestrator/lifecycle/`, HB-0808 step 11)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `inflight` | `rebuildQueue.ts` | lock | Nothing: the setup or rebuild task of each agent (a `coalescer`: every waiter shares it, and a second kick is refused or skipped, never joined). The work is an operation on disk, settled at the start (`operationsResume.ts`). A rebuild chained behind another in memory (`rebuildAfterHandover`) is owed on the agent's record first. A rebuild's run is about whether a Delete or an Archive called it off while it waited (`callOff`): either had written nothing yet (both wait for the rebuild's turn first), so the mark ends with the process and the rebuild runs as asked. |
| `rebuildQueued` | `rebuildQueue.ts` | cache | Nothing: which rebuilds wait for a slot, for the page (an `underWay`). The queue is the operations table (`queued`), put back at the start. |
| `setupWaits` | `rebuildQueue.ts` | lock | Nothing: the two-second waits of a setup for an answered bot-token step while another holder has the agent, which `stop()` ends. The step stays answered on the record (`pendingAction.received`), and the start takes it up (`resumeOperations`). |
| `imageInfoCache` | `autoRebuilds.ts` | cache | Nothing: each machine's default image is read again (ten seconds at most; a `cachedReads`). |
| `sweeping` | `autoRebuilds.ts` | lock | Nothing: the machine's own rebuild sweep under way, one pass at a time (an `underWay`); the next interval sweeps again. |
| `archiving` | `agentRecords.ts` | lock | Nothing: archives from the click to the state flip. Before its operation began nothing was changed; after, the operation is on disk (archive.ts), and the start finishes or undoes it (`resumeArchive`). |
| `deletesRunning` | `agentRecords.ts` | lock | Nothing of its own: a second Delete while one tears down is turned away (an `underWay`). A delete cut off leaves the agent DELETING in the store (written before anything is torn down), and its page offers Delete again, which finishes it (HB-0265); nothing at the start needs to make up for it. |
| `awaitingStart` | `src/api/bootManagement.ts` | lock | One deferred refresh per manager whose owner Start is unresolved at the status deadline. The opening can replace a closed-door turn. A running mark or a settlement without a mark takes it. A new boot reads the owner intent, agent state and applied fingerprint again. |
| `recovering` | `src/api/bootManagement.ts` | cache | Shares each manager's listing at first backoff and the door state at a recovered container's start with the opening's queued turn. Cleared at opening. A subsequent boot reads the applied fingerprint or the interrupted restart intent. |
| `ownerHandoffs` | `src/orchestrator/lifecycle/bootRecovery.ts` | lock | During boot, the open-door tools restart waits for the same manager’s handoff from an interrupted owner Start. Each boot settles its own owner Starts and reads the tools intents again. |
| `toolsTurns` | `src/api/bootManagement.ts` | lock | Orders the boot's tools refreshes and late check per manager. Idle turns are forgotten. The next boot reads the stored fingerprint and restart intent and opens its own door. |
| `handedOn` | `afterStart.ts` | lock | Nothing: the agents the boot's pass resumes, held from before its operations are resumed (`holdForPass`) until each one's last check, with the container `startHooksFor` handed each on for meanwhile (an operation's resume, the manager's tools restart), which the pass leaves, so that start has it once (HB-1756 review 1 #3). Empty once the pass is over; an agent handed on outside it is not noted (review 2 #5). The next process's pass reads what is owed from the record again. |
| `capHeld`, `capHolds` | `capacity.ts` | lock | Nothing: the places requests hold while they make an agent (an `underWay` by owner, and each request's release), let go when each answers, however long its work takes (HB-0630). The requests end with the process, and a row that was made counts itself, so the start needs nothing. |
| `slowHostUntil` | `agentList.ts` | cache | A minute's skip of a machine that did not answer: it is asked once more, sooner. |

Beside these: the two rebuild gates (`rebuildGate`, `checkpointGate`, `semaphore` in `src/util/queues.ts`: who waits for a slot; the operations table), locks. The sweep of the machine's own rebuilds (every `HATCHABOT_REBUILD_SWEEP_MS`, five minutes; `unref()`'d, off under VITEST or NODE_ENV=test as before) starts as the service is built and ends with `stop()`; it was never cleared at shutdown before. A sweep a restart cut off runs again five minutes after the start. The queue reads the deletes under way, and Start the archive marker, through the records part, as functions.

**The Hatchabot agent service** (`src/orchestrator/ops/`, HB-0808)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `operatorFanout` | `hatchabotAgent.ts` | lock | The order of an owner's pushes; unfinished syncs are in `agent_holds` as `docs-sync`, stored with the profile for every running target, including busy agents (HB-0834, HB-1408). The next process syncs those still owed. |
| `doormenRefreshing` | `doormen.ts` | lock | Nothing: the doormen's read under way, which a knock meanwhile shares (a `coalescer` with one key), and waits for at most a second. Until a look after the start has ended, an address nobody named is told to try again (HB-1641). |

Not a Map: the doormen's last look (`last` and `lastStarted` in
`createDoormen`, `doormen.ts`) is two plain variables, and a restart loses
nothing by it: the first knock starts a new look. The notes posted into the
manager's conversation queue in `src/ops/notify.ts` (`chains`, `queued`, built
once by the service, as before). Its one timer, the lockdown check every ten minutes
(`HATCHABOT_OPS_DRIFT_MS`, `unref()`'d, off under NODE_ENV=test only, as
before), starts as the service is built and ends with `stop()`; it was never
cleared at shutdown before.

**The Report a problem service** (`src/orchestrator/diagnostics/`, HB-0808)
has no Map or Set of its own and no timer, so no `stop()`. A draft is the
draft store's (`problem_reports`, `src/store/problemReportStore.ts`); what a
report is masked with is built for that report and dropped. The source search's slots (`runningFor`, above) are
`problemReport.ts`'s, moved in beside it, and so is the copy of the playbook
that the known-problem check and a draft's known problems both read
(`playbookCache`, its indexes `middles` and `tokens`, sorted arrays of
numbers): a cache, read and indexed again whenever the time or size of
docs/troubleshooting.md or an area file it names changes, and after a restart
on the first check (HB-1099). The area files the index names
(`playbook.ts`'s `areasCache`, HB-1632) are kept the same way, for the
index's time and size, and so are the section files the map's index names.

**The health, logs and events service** (`src/orchestrator/health/`, HB-0808)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `swapSeen`, `driftSeen` | `healthChecks.ts` | cache | What was said once is said once more: a host without compressed swap, a limit put back. |

Not a Map: the last check of all agents (`lastLimitsCheck`), read again from
`limits-check.json` by the doctor and made again by the next check. The limits
check's two timers (the first check 45 seconds after the start,
`HATCHABOT_SWAP_BOOT_MS`, and every ten minutes after, `HATCHABOT_SWAP_PROBE_MS`,
each `unref()`'d, off under VITEST or NODE_ENV=test as before) start as the
service is built and end with `stop()`; neither was cleared at shutdown
before. The daily storage measurement (`diskSweep`) runs on src/index.ts's
timer, as before.

**The moves, import and export service** (`src/orchestrator/transfer/`, HB-0808)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `gatewayRestarts` | `openclawImport.ts` | lock | Each config’s real path has one hand-over at a time, from the config read through the quiet check. A waiting caller has made no change. |
| `loadedConfig` | `openclawImport.ts` | cache | File revision loaded by the last successful restart under the lock. After a process restart the next hand-over reloads the gateway. |
| `adoptRan`, `adoptLastTry` | `adopts.ts` | cache | A deferred adopt gets one early look and its day again. The adopts themselves are in the store (`adopt_pending`). |
| `adoptWaitSaid`, `adoptRefused`, `adoptFailSaid` | `adopts.ts` | cache | What was said once is said once more: a waiting adopt, a run of refused re-points, a run of failed ones; and the first pass after a refusal looks at its gateway again before the re-point. (`adoptWaitSaid` was a module-level Set of routes.ts; now one per service, and the service is built once.) |
| `pendingLeaseFinishes` | `src/store/moveReceiptStore.ts` | cache | The ten-minute recovery pass retries the final transaction for each request whose write failed. After restart the database still holds its lease. Startup releases interrupted unlinked leases and recovers linked imports from their operations. |

No timer, so no `stop()`. A move, a move to another Hatchabot and a full
copy's import are operations on disk (`operations.ts`), settled at the start
by `resumeOperations` as before; a move another server sent here is the
store's (`move_receipts` and one lease per delivery in `move_request_leases`). Accept claims a delivery in `agent_shares` in the
same transaction that creates its draft and import operation. Recovery deletes
the draft's credentials before it commits the tombstone, reopens that claim
and records the rollback.

**The agent files service** (`src/orchestrator/files/`, HB-0808 step 13)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `agentsMdTurns` | `coreFileTurns.ts` | lock | Nothing: one write of an agent's files at a time (its core-files turn, `withCoreFilesTurn`, and its AGENTS.md turn, `withAgentsMdTurn`, are this one queue, a `keyedLock`). What waits in it ends with the process; a change cut off part-way is an operation on disk, or a snapshot taken first. It holds the two-minute deadlines of the changes waiting for their core-files turn too, which `stop()` brings forward (each is refused, as its deadline would refuse it, and never runs). |

It has no other timer: each deadline is a change's own, started when it asks
for its turn and cleared when the turn comes (`CORE_FILES_WAIT_MS`, not
`unref()`'d, as before). The core files and the Files pane keep nothing of
their own.

**The skills service** (`src/orchestrator/skills/`, HB-0808 step 13)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `skillStatusReads` | `skills.ts` | lock | Nothing: the status reads under way, one per agent and context (a `coalescer` about the context and machine). |
| `skillTrialNext` | `skills.ts` | cache | The practice cooldown: after a restart an agent may practise once more, sooner. `stop()` clears it. |

The voice service (`src/orchestrator/voice/agentVoice.ts`, HB-0808 step 13)
has no Map, Set or timer of its own, so no `stop()`. The manager's voice
grants are the store's (`voiceNetwork.ts`).

**Settings changed while running**

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `serviceSettings`, `liveValues` | `src/config/liveSettings.ts` | cache | Each service start owns its overrides, including those used by work still settling after shutdown. Standalone readers use the module default. The service manager reloads saved settings at startup. The public switch journal covers an interrupted switch. |

**The machine settings service** (`src/orchestrator/settings/`, HB-0808
step 15 part A) has no Map or Set of its own. The one search watch it builds
(`createSearchWatch`, webSearch.ts) keeps `settled` and the check and
the pass under way, `running` and `passing` (below, with the modules); a
check or a pass cut off by a restart is made again by the tick. A key is
the secret store's, and reaches an agent at its provision (provisioning/runtimeSpec.ts),
as before; which provider an agent searches with is put right by the
watch's next pass. The watch's tick (every ten minutes, `unref()`'d, off
under VITEST only, as before) starts as the service is built and ends with
`stop()`; it was never cleared at shutdown before. A default for this
machine is .env's, written before it is applied; an agent it did not reach
gets it at its next rebuild, as before.

**The definition service and the agent secrets service**
(`src/orchestrator/definition/`, `src/orchestrator/agentSecrets/`, HB-0808
step 15 part C) have no Map, Set or timer of their own, so no `stop()`. A
push's four slots (`semaphore(4)`) and its deadline are per request, as
before. Setup values and a push take each agent's core-files turn (the
files service's) and its busy flag; a change cut off by a restart left its
`pre-params` snapshot, as before. An environment value is the secret
store's, written before its row (the row the variables' store's,
`src/store/agentEnvStore.ts`, on the Store's connection); a value whose row
a restart kept from being written is a secret no row names, as before. A bot token is held by
the Telegram channel, in memory and on disk (telegramManual.ts), and the
step is marked answered in the store before setup takes it (HB-0542), as
before.

**The home screen service** (`src/orchestrator/homeScreen/`, HB-0808 step 15 part C)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `iconRuns`, `iconIdeaRuns` | `homeIcons.ts` | lock | Nothing: one of each at a time per owner (picking icons, ideas for one; each an `underWay`). |

They were in the route registry's closure, one of each per `registerRoutes`;
they are one of each per service now, built once per `registerRoutes`, so
nothing changes. The order, the groups and the planned agents are the
store's (the plans the plan store's, `src/store/plannedAgentStore.ts`, on
the Store's connection). No timer, so no `stop()`. After the final HTTP route is registered
and startup checks for cancellation, `startRouteBackgroundWork` calls the
model changes service's `atStart()` to backfill and prune the ledger.

**The memory search service** (`src/orchestrator/memorySearch/`, HB-0808 step 13)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `runnerEmbedders` | `memorySearch.ts` | cache | Nothing: each runner's service is made again on first use. Its state is on disk (`embed-hosts/<host id>`: enabled, its keys and guests), and the agents' key hashes are the store's. |

Its timers are `scheduleEmbedderBoot`'s (src/embedder/embedder.ts), started
by `startTimers()` where routes.ts started them, outside tests only (not
under VITEST or NODE_ENV=test), as before: the boot start
(`HATCHABOT_EMBED_BOOT_MS` or 15 s), the first health pass 30 s after it, and
the health loop every `HATCHABOT_EMBED_HEALTH_MS` or five minutes, all
`unref()`'d. Their stop was not kept before; `stop()` ends them now. The
per-model turns (`modelTurns`) stay a module-level lock of
src/embedder/embedder.ts.

**The conversations service** (`src/orchestrator/conversation/`, HB-0808 step 13, HB-0826)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `sessionsCache` | `conversations.ts` | cache | Nothing: each agent's sessions file is read again at the next list (the first read waits up to three seconds, then fills the cache behind the answer). "Last active" and the unread mark come back with it; the seen marks are the store's (`agent_seen`). A delete or an archive drops the agent's entry when it is done (`forgetAgent`, HB-0914, HB-1362); an entry read on another machine or container than the agent's now (a move, or one put back) is dropped at its next look, with its quiet tasks: a read under way there may still fill it as it ends, with the place it was read from, and that entry is never answered. One under way across an archive fills nothing. A rebuild keeps it: the new container reads the same volume, and the entry is read again after its minute, as any other. |
| `quietTasksCache` | `conversations.ts` | cache | Nothing: an agent's quiet tasks are read again at its next read that finds scheduled runs. A delete or an archive drops the agent's entry (`forgetAgent`, HB-0914, HB-1362), and so does the sessions entry's next look after a move; a read under way across a move, a delete or an archive does not put it back. A rebuild keeps it: it is read again once a task has run, or ten minutes on. |

The Recent capture (`RecentTracker`, src/orchestrator/conversation/recent.ts) keeps each
agent's last line in the store (`setAgentRecent`); its reads in flight
(`#inFlight`) are a lock that ends with the process. The only timer is the
first read's three-second wait (`SESSIONS_FIRST_WAIT_MS`, `unref()`'d, per
read, as before), so no `stop()`.

**The consult service** (`src/orchestrator/consult/`, HB-0808 step 13)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `a2aInFlight` | `consults.ts` | lock | Nothing: the one turn per agent (an `underWay`, whose release `turns.take` gives; `turns`: a consult answered, an ask, a checkpoint, a distillation; a consult waited on is `a2aCallerHolds`'s, each role letting go of its own hold only; a Recover context turn running counts too, read from `recovering`). A turn cut off by a restart ends with the process: its caller had no answer, and asks again. |
| `a2aCallerHolds`, `a2aOwnerLive` | `consults.ts` | lock | Nothing: how many consults each caller waits on, and each owner's consults in flight (each an `underWay`, counted). A consult cut off is gone with them. The hourly count per caller is in the store (`rate_hits`). |
| `a2aRateWaiting` | `consults.ts` | lock | Nothing: hourly slots reserved for admitted consults that have not reached exec (an `underWay`, counted per caller). Refusals release them; dispatch records the hit in the store before releasing the slot. No model turn has begun for a reservation lost on restart. |
| `callTokenMints` | `peers.ts` | lock | Nothing: a call token is minted again when its two halves disagree. |

It was the route registry's closure (one copy per `registerRoutes`, as
now). No timer: a consult's time limit (`HATCHABOT_A2A_TIMEOUT_MS`) is its
exec's, per request, as is an ask's and a distillation's
(`HATCHABOT_ASK_TIMEOUT_MS`); routes.ts reads the four settings and hands
them in, as before.

**The memory service** (`src/orchestrator/memory/`, HB-0808 step 13)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `recovering` | `contextRecovery.ts` | lock | One recovery turn per agent (Recover context's slots, a click's or one the AI sources service chains behind a bulk switch's rebuild, `afterRebuild`; each held by its own attempt, and the idle sweep counts an agent with one as busy). The turn itself runs on in the agent's container (`nohup`) and confirms in its chat; its slot is held while its process runs (the PID and start time its launch prints, looked at every half minute and before a sleep by hand; a zombie is ended), and from the check that lets it in (its history staged, then launched) until it ends, the agent's one turn is taken; one after a switch's rebuild is not run when a turn is answering then (HB-0887); one chained behind a switch's rebuild is kept on that rebuild's operation too (`recoverOn`), so the rebuild a restart puts back in the queue is followed by it (`requeueRebuild` in `operationsResume.ts`); one whose rebuild the next start finished instead (it had begun on the container) is not run, and the page offers Recover context (HB-0832). |
| `recoveryExpiries` | `contextRecovery.ts` | lock | Nothing: each slot's timers (`unref()`'d), which `stop()` ends: the next look at its turn's process, and fifteen minutes as the ceiling (all a turn whose process is not known has). |

`recovering` was a module-level Set of src/api/routes.ts, shared by every
`registerRoutes` in a process; it is one per service now, and the service
is built once per `registerRoutes`. The server calls that once
(src/index.ts), so nothing changes there; tests that build several apps no
longer share it, and none relied on it. Its timers were never ended
before; `stop()` ends them now (being `unref()`'d, they never held the
process). The checkpoint, ask and distillation keep nothing of their own:
each takes the consult service's `turns`. The merge takes the master's
core-files turn and its busy flag, and the proposal is claimed in the
store before anything is written (reopened when the write fails). A claim
a restart cut off is put back to waiting at the next start (HB-0888), and
after the shutdown drain, while SQLite is still open, so a release from before 2.191.0, which
knows no 'merging', lists it after a rollback (HB-1171).

**The accounts service** (`src/orchestrator/accounts/`, HB-0808 step 15 part B)

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `recoverySentAt`, `publicRecovery` | `telegramRecovery.ts` | cache | The counts of recovery asks: they start again, so one more message per name can be asked for in the window after a restart. A link that is still good is never replaced, from the store (HB-0836). |
| `threadCache` | `people.ts` | cache | Nothing: each agent's sessions are read again for the roster. A reading is reused for a minute, and each roster drops those older than that, so one for an agent deleted or stopped since is kept only until the first roster after its minute (HB-1132). |
| `challenges` | `secondFactors.ts` | lock | A passkey ceremony under way is begun again: each is its person's and kind's (`issue`, `take`), voided by a reset or a removed factor (HB-1621: it was the second-factor routes'). |
| `familySwitchRunning` | `familyAccounts.ts` | lock | The switch to accounts under way (an `underWay`, one key; see below). |

The switch to accounts keeps one at a time with an `underWay` of one key
(`familySwitchRunning`, a lock): a switch cut off by a restart left its
account with nothing to finish it, and the next try replaces it (HB-0423),
as before; the .env is written after the account and before the adoption,
which the first sign-in makes up for (index.ts). Its restart timer (1.2 s
after the answer, `unref()`'d, only under a supervisor and not under VITEST)
ends with `stop()`, which the process's own shutdown follows with an exit
anyway, so nothing changes at exit. The roughly constant answer time of
"Forgot password?" (at most 0.9 s per request) is the route's, and ends
with its request.

**The reach service** (`src/orchestrator/reach/`, HB-0808 step 15 part B)
has no Map or Set of its own. The address the tailnet probe found is a plain
variable (`detectedUrl`, a cache: the probe finds it again 4 s after the
start, and until then the app shows HATCHABOT_PUBLIC_URL as set, as before;
an address written for links is .env's). That written address is also a
plain variable of the module (`publicUrlWritten`, HB-1314), for the origin
check and the session cookie's https fallback, which judge a request with
no service to hand: a restart reads it from .env. The probe's two timers (4 s after
the start, then every ten minutes, each `unref()`'d, off under VITEST or
NODE_ENV=test, as before) start as the service is built, earlier in the same
synchronous part of `registerRoutes` than before, and end with `stop()`;
they were never cleared at shutdown before.

**The route registry's closure** (`src/api/routes.ts`) holds no Map or Set
of its own: the last three (`removingHosts`, `remoteProviderCache`,
`webChatInFlight`) moved to the services that own them (HB-1619), in the
tables below.

**Modules of `src/orchestrator/`**

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `capabilityTurns` | `health/capabilities.ts` | lock | Serializes readings of the same agent. A waiting caller gives up after 40 seconds. The alerts and their transitions are stored together in SQLite. |
| `reservations`, `freed` | `coordination/reservations.ts` (its facade `coordination/busy.ts`: the busy flag) | lock | Each agent's one reservation, with its holder (only the registered reservation object can be reused, and only its release lets it go, HB-1385) and what it was taken for (its purpose, named at every take, HB-1465), and who waits for one to be let go. The work it guarded ends with the process, and what that work left is made up for at the start by what its purpose is: a long change is an operation on disk, settled by `resumeOperations` and left alone by reconcile meanwhile; a start, stop, sleep, wake or pause leaves the record for reconcile to judge by the container; downloads and manager tool refreshes additionally keep their owed restart in the store (`download-stop` and `ops-tools-restart`); what is owed after one is in the store (an AGENTS.md sync and a budget's pause in `agent_holds`, a bot handover's rebuild on the agent's record, template tasks still to add, an adopt's re-point); a write to its files, tasks, apps, settings or people is one change that ends where it stood, with its own snapshot or record. Cut off, some leave an agent that ran stopped until its owner starts it (see the backlog): a bot handover (Telegram's detach or swap, a Discord or Slack bot's swap or detach, `stopForBotHandover`), with only its rebuild owed at that Start (HB-0830). Downloads and manager tool refreshes now keep their owed restart in the store. The reservations themselves are never kept in the database: `test/reservations.test.ts` restarts in the middle of one of each (a Stop, an Archive, an AGENTS.md sync, a file save before its rename). |
| `removingHosts` | `machines/hostProviders.ts` | lock | Nothing of its own: one removal of a runner at a time (an `underWay` by host). A removal cut off leaves the host's row, and Remove is pressed again (HB-1619 moved it out of the routes' closure). |
| `remoteProviderCache` | `machines/hostProviders.ts` | cache | Nothing: made again on first use (HB-1619 moved it out of the routes' closure). |
| `aliasCache` | `lifecycle/defaultAliases.ts` | cache | Nothing: read again (HB-1619 moved it out of the routes' closure; a `cachedReads`, ten seconds). |
| `restartsSeen` | `lifecycle/selfRestarts.ts` | cache | A container's restart while Hatchabot was down is not noticed (HB-1619 moved it out of the routes' closure). |
| `filesReplacing`, `watchers` | `coordination/operations.ts` | lock | Nothing: a snapshot compares the count before and after one read; a wait for an operation's row. |
| `embedDecision`, `renderedFrom` | `provisioning/runtimeSpec.ts` | lock | Nothing: what one build hands its own next step, until its container is accepted. A build cut off before that is run again and decides again. |
| `gitAccessTurns` | `apps/gitDataSources.ts` | lock | Nothing: a key not scrubbed is a removal in the store. |
| `renderRefused` | `coordination/renderRefusals.ts` | cache | A rebuild refused at render is tried once more by the sweep, sooner. |
| `settlingBuilds` | `machines/runtimeImages.ts` | lock | One tag comparison per interrupted operation at a time. The recorded checking-tags step lets the timer finish an abandoned comparison. |
| `owedHooks` | `provisioning/readiness.ts` | lock | Nothing: the owed rebuild hooks under way (a coalescer by agent, host, container name and due value), one run of each at a time, so a start handed on twice runs its hook once (HB-1768). Before dispatch, the verified container and due value go into an `owed-hook-attempt` hold in the same transaction that consumes `rebuild_hook_due`. Boot and periodic recovery settle abandoned receipts. The confirmed Activity result and receipt removal commit together. |
| `sessionsGapAfterForce` | `provisioning/memoryIndex.ts` | cache | One forced index more at the next rebuild, at most. |
| `unsureSaid`, `budgetUnsureSaid` | `files/agentsMd.ts` | cache | A section its code fences leave unsure, or an AGENTS.md or TOOLS.md that is a link (HB-2061) or too large, is said once more, at the next sync and at each start's `tellRunning`. |
| `markPending`, `waking`, `idleSweeping`, `sweeping` | `lifecycle/hibernate.ts` | lock | Nothing: a bedtime is on the record before the container stops. `markPending` is the bedtime mark being read per durable sleep ID (an `underWay`, a hold per read: two sleeps of one agent can read at once, after each one's reservation is let go). `waking` is the wake under way per agent (a `coalescer`), which every ask meanwhile awaits. `idleSweeping` and `sweeping` are the idle sweep and the wake sweep under way, one pass of each at a time (each an `underWay`); the next interval sweeps again. |
| `wakeFailures`, `refusedTokens` | `lifecycle/hibernate.ts` | cache | Three more tries at a wake that fails; a refused token is said once more. |
| `compactingNow`, `capSyncs` | `coordination/compactionState.ts`, `memory/compaction.ts` | lock | Nothing: `compactingNow` is the compactions under way, by agent (an `underWay`). a cap not written is found by the next pass. A compaction cut off is finished in the ledger as interrupted at the next start (`finishInterruptedCompactions`), saying whether it had been sent to the agent; it is not run again. |
| `sampling`, `lastStarted` | `usage/sourceUsage.ts` | lock, cache | Nothing: list order once. |
| `refusals`, `retried` | `usage/budgets.ts`, `usage/usageAlerts.ts` | cache | A refusal's daily line, or a warning that did not arrive, once more. |
| `setOwners`, `copiesUnderWay` | `backups/backupFiles.ts` | cache, lock | Nothing: a move's leftover copies are swept at the start. |
| `memo`, `assertions` | `coordination/dmPolicyMemo.ts` | cache | Every door policy is asserted once more. |
| `channelConfigTurns` | `members/members.ts` | lock | Nothing: one write of an agent's chat-app access on its volume at a time (`inChannelConfigTurn`: its door, a grant or a scrub of someone, a room's users, the rest of an app's section of openclaw.json), in the order asked for, each deciding what it writes in its turn (HB-1554); one per process, kept by its store. Each write of an owner's press waits about half a minute at most for its turn (`PRESS_WAIT_MS`: a press with several apps' doors, and a look again, a few times that), and a turn asked for inside its own agent's turn is refused (`turnsHeld`, an AsyncLocalStorage), not left waiting for itself. What waits ends with the process. A removal cut off in its turn leaves the row active (its flip is the turn's last step), so they are still listed until the owner removes them again; an old process's one-shot still writing is removed before the next process's first write on that volume (HB-0509). |
| `cache`, `hits` | `machines/runtimeCaps.ts`, `usage/agentCosts.ts` | cache | Nothing. |
| `probing` | `machines/runtimeCaps.ts` | lock | Nothing: the probe under way per image (a `coalescer`), which everyone asking meanwhile waits for (HB-1020). |
| `settled` | `settings/webSearch.ts` | cache | Nothing: each agent's search setting is looked at once more. |
| `running` | `settings/webSearch.ts` | lock | Nothing: the check of the quota under way, which a check asked for meanwhile shares (a `coalescer` with one key); a recheck waits for it and checks again. |
| `passing` | `settings/webSearch.ts` | lock | Nothing: the pass over the agents under way, and one more round for what was asked meanwhile (a `rounds` with one key); the next tick passes again. |
| `warmCache` | `sources/warmModels.ts` | cache | Nothing: each model server is asked again (a `cachedReads`, 15 seconds from each answer: one question at a time per server, HB-1102). |
| `sweeping`, `buildFailed`, `sizes` | `console/browser.ts` | lock, cache, cache | A failed browser image build is tried once more, sooner. The sweep under way on each machine (`sweeping`, a `coalescer`) ends with the process. |
| `#verifiedCopies` | `console/controlUiCopies.ts` | cache | The next reader verifies the on-disk console copy for that image ID again. |
| `heldFor` | `api/console/consoleRelay.ts` | lock | Nothing: the bytes held of each agent's console answers, which end with the process. |
| `#state`, `#ready`, `#named`, `#roomMade` | `console/consoleAccess.ts` | cache | Nothing: each gateway is asked again. |
| `#inflight`, `#sockets`, `#held` | `console/consoleAccess.ts` | lock | The open guest consoles. `#inflight` is a `coalescer` about the list of names each run is for. |
| `#inFlight` | `conversation/recent.ts` | lock | Nothing: the Recent reads under way, by agent (an `underWay`). |
| `#jar`, `connectionChains` | `google/googleConnections.ts` | lock | A consent under way: Connect is pressed again. |
| `vaultChains` | `google/googleConnections.ts` | lock | Nothing: one link or delete of an owner's Google connections at a time, and the vault's pass's try at each of their deleted tokens. A delete cut off has its removal recorded on every agent, and is pressed again; one cut off once its row has gone left a `connection_cleanups` row, which the pass takes up. |
| `keyMaking`, `rowLocks`, `runningFor` | `machines/runnerSetup.ts`, `apps/appPending.ts`, `diagnostics/problemReport.ts` | lock | Nothing. `runningFor` is the source searches under way, by caller (an `underWay`, counted). |
| `playbookCache` (`middles`, `tokens`), `areasCache` | `diagnostics/problemReport.ts`, `diagnostics/playbook.ts` | cache | Nothing: the playbook is read and indexed again on the first known-problem check, as it is whenever the time or size of its index or an area file changes (HB-1099, HB-1632); the map's index is read again when its time or size changes. |

**The rest of `src/`**

| State | Where | Kind | What a restart loses |
| --- | --- | --- | --- |
| `onceHeld` | `api/requestHolds.ts` | lock | Nothing: one request at a time for a key (HB-1619 moved it out of the routes' closure). |
| `webChatInFlight` | `api/chat/webChat.ts` | lock | Nothing: web chat turns in flight, one per person at a time (HB-1619 moved it out of the routes' closure, unchanged). |
| `keyedLock` | `util/queues.ts` | lock | Nothing of its own: each lock it makes is a row in these tables under the name it is kept as (`agentsMdTurns`, `rowLocks`, `envLocks` and the rest), holding each key's turns (forgotten once idle) and the deadlines of the waiters with a wait limit (brought forward by its `stop()`). What waits in one ends with the process. |
| `coalescer`, `revisions` | `util/queues.ts` | lock | Nothing of their own: each one made is a row in these tables under the name it is kept as. A coalescer holds each key's run under way (`waking`, `probing`, `keyMaking`, `knockReads`), forgotten as it settles; a `revisions()` holds each key's newest request while it is current and not ended (`#stepTurns`, `#keyChanges`, `#changes`), and nothing for an idle key. What either holds ends with the process. |
| `embedKeyListeners` | `store/store.ts` | cache | Each active memory search service subscribes at construction and unsubscribes after its shutdown drain. The key hashes live in SQLite. |
| `#pending`, `#changes` | `channels/telegramManual.ts` | cache, lock | Nothing: a pasted token is held on disk and read back at the start. `#changes` (a `revisions()`) is each change of an agent's held token, which the boot read checks before it takes what it read; it keeps an agent only while that read runs. |
| `pastedBotTurns` | `orchestrator/channels/botChanges.ts` | lock | Pasted Telegram Adds take turns per case-insensitive handle through insertion or cleanup. A restart drops pending requests. |
| `chatSecretHolds` | `store/chatSecrets.ts` | lock | Counts active setup, attach and farewell readers by database and credential. The final release checks remaining row owners. After restart the orphan sweep removes unclaimed attempts. |
| `#nameTurns` | `channels/telegramPool.ts` | lock | Nothing: one name write per pool bot at a time; a name still owed is in the pool's table (`desired_name`) and the sweep writes it. |
| `#sayingGoodbye` | `channels/telegramPool.ts` | lock | Nothing: a freed pool bot is not leased while a farewell goes out (an `underWay`, a hold per bot for each release saying goodbye), and a lease that finds only such bots waits for the first to be out, or for any spare freed meanwhile (`#spareFreed`, which the last farewell of a bot tells), 70 s at most, then looks once more. A farewell a restart cut off stops there; whom it told is in the pool's table (`farewell_told`), so the same release run again tells only the rest. |
| `#releasedFrom` | `channels/telegramPool.ts` | lock | Nothing: which agent this process let each pool bot go from, and when, so that a lease waits for that agent's channel row to go rather than call the bot connected, for 70 s from the let-go (or its farewell's end) at most; a row still there after that is a live agent's, as after a restart. After a restart, a row a detach or delete left keeps its bot out of the pool (never offered, nor removed) until that Detach or Delete is run again. |
| `IN_FLIGHT`, `VOLUME_LOCKS` | `providers/localDockerProvider.ts` | lock | Nothing (`IN_FLIGHT` is an `underWay`): one-shots a process left are swept, and each volume is looked at once after a start. |
| `COPYING` | `providers/localDockerProvider.ts` | lock | Nothing (an `underWay`): a model copy ends with its process, and the next process's sweep takes the container it read from. |
| `GIVEN_UP`, `LOOKED`, `UNLISTED`, `#infoCache`, `#listing` | `providers/localDockerProvider.ts` | cache | Nothing: one look per volume. `#infoCache` and `#listing` are each a `cachedReads` (a container's inspect, and the machine's running containers with their OpenClaw labels, kept twenty seconds when they answered). |
| `#tunnels`, `#tunnelOpening`, `conns` (in `openTunnelFront`) | `providers/localDockerProvider.ts` | lock | The open tunnels to runners, opened again on use; `conns` is each tunnel's accepted connections to its port and the ones it opened to ssh's socket, a pair per console connection, each gone as it closes. Closing the tunnel (its agent stopped or destroyed, its runner removed, its ssh or socket gone) closes its port and destroys every one left. A restart loses nothing: its ssh ends with the process (`SSH_UNDER_WATCH`), and the socket folders it left are removed at the next opening (`reclaimTunnelFolders`). |
| `#networkRemake` | `providers/localDockerProvider.ts` | lock | Nothing: the agents network being made again, which every use that finds it gone meanwhile shares (a `coalescer` with one key, HB-1029). |
| `asking` | `providers/dockerContext.ts` | lock | Nothing: a start's ask for the docker CLI's current context while it has pinned none, which every read of what the daemon is meanwhile shares (a `coalescer` with one key, HB-1728); the next process asks at its own start. |
| `#reachPending` | `providers/localDockerProvider.ts` | lock | Nothing: a runner's reach probe under way, which every ask meanwhile shares (a `coalescer` with one key); the answer it remembers is lost too, and the next ask probes again. |
| `#work`, `#retired` | `util/appShutdown.ts` | lock | Requests and jobs hold the runner providers they have used until they finish. An endpoint removed from the cache is disposed when its last user leaves or shutdown reaches its deadline. |
| `#timers`, `#cancelWaits` | `util/appShutdown.ts` | lock | Startup timers and service polling waits end at shutdown. Boot starts the schedules again. |
| `admissions` | `api/appShutdown.ts` | lock | Each HTTP request keeps its admission through authentication and handler entry. A disconnect during verification leaves the hook in the drain. |
| `upgrading`, `sockets` | `api/appShutdown.ts`, `ops/opsServer.ts` | lock | Open console upgrades and management connections close with their listener. |
| `providers` | `index.ts` | cache | Boot constructs the shared providers. |
| `modelTurns`, `envLocks` | `embedder/embedder.ts`, `config/envFile.ts` | lock | Nothing: a half-made model copy is cleared at the next fetch. |
| `#removing` | `embedder/embedder.ts` | lock | Nothing: the removal of a runner's service under way (an `underWay`, held in its `#serial` turn); a key change meanwhile queues no copy. |
| `#keyChanges` | `embedder/embedder.ts` | lock | Nothing: whether the keys file changed while a start copied it to a runner (a `revisions()`, one key); the next start copies it again. |
| `buckets`, `byteBuckets`, `inflightBy` | `embedder/door.ts` (the embedding door's own process, in its container) | cache, cache, lock | Nothing at a restart of Hatchabot: the door runs on. Its own restart gives each key a full minute's calls and bytes again, and ends the calls in flight. A key's buckets are dropped once they are full again, looked at once a minute, and its count of calls in flight at zero, so a deleted agent or guest leaves nothing behind (HB-1022). |
| `failures`, `strikes` | `api/signIn/auth.ts` | cache | A count below its limit starts again (the rest of one window's tries). A count that refuses (a lockout) and its strikes are in the store as well (`rate_hits`) and read back at the start, under the same bound (HB-0836). The bound is 10,000 counts: past it, this machine's own side's address counts below their limit and names typed there that are nobody's account go first, then that side's address lockouts (a peer on the machine can forge forwarded-for addresses); every count at the public address (all held to the public ceiling), the ceiling itself, accounts' counts and the shared ones go last. So no flood from the machine's side lets an account's lockout, a public address's lockout or the public ceiling go (HB-1389). Only a count at the public address gets a strike (a forwarded-for address that reads like one is an address on this side), and the strikes are held to the same bound (HB-1389 review). |
| `pending` | `api/signIn/auth.ts` | lock | Nothing: guesses being checked, a hold per guess in each of its buckets (an `underWay`, counted). |
| `switching` | `api/machine/reachRoutes.ts` | lock | Nothing of its own: the switch of public access under way, on, off or a recovery, one at a time (an `underWay`, one key). A switch cut off leaves its note beside .env, and the next start takes it back (docs/public-access.md, "A crash while switching"). When the note, database and settings all refuse Off, the detailed cleanup targets stay in memory (`unkept`) for retry on status or stop. A surviving empty mark beside the database keeps public access off across restarts until the owner completes a confirmed On. Without a mark or another durable record, the saved setting can reopen public access. |
| `revoked`, `unsaved` | `api/publicAccess.ts` | cache, lock | Nothing: the signed-out passes are in the store and read back at the start. A sign-out whose record could not be written was refused (503) and is written again until saved (HB-0957); one still not saved at a restart is lost, and its copies work again. |
| `noticePairs`, `noticeDay`, `announced`, `perAddress` | `api/publicAccess.ts` | cache | The limits on new-device notices and the per-minute ceiling start again; a sign-in is announced once more (HB-0836). |
| `accepted` | `api/publicStartup.ts` | lock | Private TCP connections accepted during startup recovery. Their endpoints also identify the TLS socket. Released on close or when startup finds no pending note. |
| `sockets`, `upgraded`, `publicSockets`, `proxySockets`, `decided`, `#waiting`, `unanswered`, `running` | `api/publicAccess.ts`, `api/trust.ts`, `api/proxyListener.ts`, `api/console/consoleProxy.ts` | lock | The open connections, and what each console socket still waits for; for each connection to the listener for a proxy, whether its peer's user is believed, and whether a "cannot tell" is being asked again (HB-1239). |
| `#writing`, `releasing` | `api/console/consoleProxy.ts` | lock | Nothing: the piece of a guest console's outbox being written to its socket, one at a time (an `underWay` per outbox, one key), and the pass that sends on what a guest's connection kept back, one at a time (an `underWay` per connection); the connection ends with the process. |
| `asking` | `api/proxyListener.ts` | lock | Nothing: the look under way at who sent a forwarded request to the app's own port (the warning that a proxy points there), one at a time (an `underWay`, one key); the next such request looks again. |
| `holding` | `api/proxyListener.ts` | lock | Whether the listener for tailscale serve is held while Tailscale Funnel publishes it (HB-1861; an `underWay`, one key, held or not, let go all at once). A restart loses it, and the start makes up for it: the switch note, the cleanup record or the mark beside the database that kept the check has the start remove the forward or refuse while it is there (`test/reach.test.ts`, test 16 of design S99, restarts in the middle). With all three refused, the stop logs `public.private_unkept` and a restart opens the listener behind the forward (design S99 §4, residual). |
| `#certs`, `cache`, `files` | `api/signIn/identity.ts`, `api/console/controlUiMath.ts`, `api/machine/pageRoutes.ts` | cache | Nothing. |
| `#certFetch` | `api/signIn/identity.ts` | lock | Nothing: Google's certificate fetch under way, which every sign-in that needs it meanwhile waits for (a `coalescer` with one key); the next is no sooner than a minute after it began. |
| `confirmers`, `opsBrokers`, `confirming` | `api/ops/mgmtChat.ts` | cache, cache, lock | Nothing: a card is in the store. |
| `#map` | `mgmt/pendingStore.ts` | cache | Nothing where it is backed by the store (the web's cards); a chat confirmation of two minutes is asked again. |
| `refused`, `allowed` | `api/signIn/firstAccount.ts` | cache | Nothing: asked of the store again. |
| `#last`, `#names` | `api/console/guestConsoleLog.ts` | cache | A guest's console visit is written to the timeline once more. |
| `drifted` | `ops/opsDrift.ts` | cache | Why the manager's key is suspended, found again at the next check within ten minutes. The suspension is in the store. |
| `tunnelsBy` | `ops/opsServer.ts` | lock | The manager's open tunnels, counted per key (an `underWay`). |
| `results`, `hits`, `#sent` | `ops/opsWeb.ts`, `ops/push.ts` | cache | Search results kept for a follow-up, and the hourly counts of searches and pushes, which start again. |
| `chains`, `queued` | `ops/notify.ts` | lock | A note still waiting for the manager's turn is not given. The outcome it was about is on the home screen. `queued` counts each owner's notes queued or in their turn (an `underWay`). |
| `#serviceTurns` | `embedder/embedder.ts` | lock | Start, Stop, restart, removal and health checks run one at a time per service. A restart ends its queued turns. |
| `configWrites` | `machines/runnerSetup.ts` | lock | Concurrent runner registrations serialize the SSH config rewrite. A later registration reads the file again. |

Three promise tails have additional readers. The embedder's `#pushLater`
gives a build the result of the last key copy and lets removal drain it.
Telegram's `#loaded` lets token lookups await boot loads that have already
been requested, including their failures. The peer-user lookup's `last`
and `next` share the *next* read among pending callers. An arrival during
that read needs another read that starts after it arrives.

**Page-script registrations**

| State | Where | Kind | What a reload does |
| --- | --- | --- | --- |
| `ownerLifetimes`, `displayedSecrets` | `web/app/core.js` | cache | Each page starts with empty account lifetimes and secret displays. An account change or a closed opening cancels its questions and erases its displayed values. |
| `pageEvents`, `pageActions` | `web/app/core.js` | cache | Each feature registers its event handlers and named markup actions as its script loads. |
| `pageCodesTurns` | `web/app/signin.js` | lock | One request for one-time codes of a kind (backup codes, a recovery code) at a time, across Settings openings, until its codes are shown, put away or let go (HB-0523). A reload starts with none waiting; a request whose page went is not sent. |
| `pageSecretOwner`, `pageSecretShownAs` | `web/app/signin.js` | cache | Whose the one-time codes on the screen are, which of that person's codes of the kind they are (a turn of `latest()`, HB-1971), and what goes with them wherever they wait (the family switch's code: the shared owner a read may name without it being let go, and its own notice, HB-1972): only the newest are shown or kept for later, and what waited on older ones goes on with them. A reload starts with no codes on the screen; the page waits to reload while any are shown or kept. |

**The browser’s agent sheet** (`AgentSheetSession` and `ScheduleSheetSession`)

| State | Where | Kind | What closing the panel loses |
| --- | --- | --- | --- |
| `this.pending` | `web/app/sheetstate.js` | lock | Disposing the opening aborts the requests and invalidates their confirmations and replies. |
| `this.reads`, `this.baselines`, `this.fills` | `web/app/sheetstate.js` | cache | A new pane tracks its own read order, field fills and saved values. |
| `prompt.waiters` | `web/app/signin.js` | lock | Each challenged request joins the shared second-factor prompt. Closing its opening releases its wait. The last one cancels verification and closes the prompt. |
| `pendingQuestions` | `web/app/core.js` | lock | Counts queued and visible questions by their initiating signal so a poll keeps the opening until the answer. |
| `editReverting` | `web/app/connections.js` | lock | Locks the editor from restore dispatch through operation completion, including while reconciling a lost acknowledgement. Each opening registers its own reload. Save becomes available when the selected file loads. |
| `this.presses`, `this.listSaves` | `web/app/sheetstate.js` | lock | Button holds and list saves end with the opening. |
| `this.notes` | `web/app/sheetstate.js`, `web/app/panels.js` | cache | Opening Schedule reads the agent’s task notification choices again. |

## Lock order (HB-1622)

The following primitives coordinate work on agents and shared resources.

- **The agent's reservation** (`whileBusy`, `markBusy`;
  `src/orchestrator/coordination/reservations.ts`) is a try lock: a take while
  it is held is refused at once (`AgentBusyError`), never queued. Code can
  wait for it to be let go (`busyDone`, `freedWithin`), but that is a wait
  on its own, not a take.
- **Keyed locks** (`keyedLock`, `src/util/queues.ts`) and the rebuild
  queue's slots (`rebuildGate`, `checkpointGate`, `semaphore`) wait: a turn
  or a slot that is taken is waited for, in order. A keyed lock's waiter may
  carry a signal, which ends its wait at once; `tryRun` takes a free turn or
  none, never waiting (the image tag claim's try-once); `close` refuses every
  waiter and every later take until `open` (an install's image tag locks at
  its machines service's stop).
- **A coalescer** (`coalescer`) never waits for another run of its key: an
  ask joins the run under way. But a caller that awaits a run waits for
  whatever that run takes: a wake (`waking`) takes the agent's reservation,
  then its limits turn. The same holds for a run that goes round again
  (`rounds`: an ask while it runs is one more round of it) and a read kept
  (`cachedReads`).
- **A guard of the work under way** (`underWay`) never waits: a take while
  it is held is refused or skipped by its caller (`tryEnter`), or held beside
  the others (`enter`, `whileHeld`), as the reservation is for an agent.

The paths in `src/orchestrator/coordination/lockOrder.ts` are outer first.
The test installs an async-context observer on these locks and checks the
following table against the typed paths.

| Lock path | Where it is taken |
| --- | --- |
| `checkpointGate` → `rebuildGate` → `reservation` | A checkpoint returns its slot as soon as it finishes inside the rebuild. |
| `reservation` → `#nameTurns` | Setup or rebuild updates the pool bot’s name. |
| `reservation` → `gitAccessTurns` | Setup or rebuild installs Git access. |
| `reservation` → `connectionChains` | Setup or rebuild refreshes Google connections. |
| `reservation` → `capSyncs` | Setup or rebuild syncs the context cap. |
| `reservation` → `sampling` | Setup or rebuild samples usage. |
| `reservation` → `limitApplies` | Start applies the agent’s current limits. |
| `waking` → `reservation` → `limitApplies` | Concurrent requests share a wake. The wake reserves the agent before applying its limits. |
| `limitApplies` → `channelConfigTurns` | A limits turn applies the files cap in the channel config turn. |
| `reservation` → `agentsMdTurns` | Docs sync, data sources and adopt re-pointing edit the core files. |
| `reservation` → `channelConfigTurns` | A Discord unlink, membership change or restore updates channel config. |
| `reservation` → `rowLocks` | Archive or app removal drops a pending app change. |
| `reservation` → `recipeBuilds` | Move or import builds the image that travels with the agent. |
| `recipeBuilds` → `recipeBuilds` | An import onto a runner takes this machine's turn of the tag, then the runner's, whether it pins the image or builds it: a waiter never makes the turn's holder fail. A pin waits at most a minute for both, on one monotonic deadline (HB-1962); meanwhile it has no agent row, but holds what its request holds from the start: an upload's capacity slot (given up as the row is made, or as the request answers; with one agent left in the fleet's allowance another create is refused, 429, for that while), or a move's receipt lease (linked to the row, finished with the outcome). Nothing takes the turns the other way round, and a Delete or a build of the Images page takes one turn alone, needing neither hold. The tests' lock-order check judges the two by machine (`nests`: this machine's first), not by the keys' order. |
| `imageClaims` → `imageTurns` | A producer of an image tag (a base build, a derived or recipe build, Install image) holds the tag's build claim while it makes the image under a private name, and takes the publish turn only to name it (`publishTag`, design S91). Both are keyed `<daemon> <canonical tag>`; the claim is taken try-once (busy: 409 `image_busy`) or waited for with the waiter's signal. Nothing takes a claim inside a turn. Built for the writers that move onto them in streams B2–B4. |
| `imageTurns` → `imageTurns` | One operation that writes or pins a tag on two daemons (an agent on a runner pinned on this machine and there, a class edit's members) takes each publish turn once, keys ascending (`inTurns`, one deadline for all), or tries each once and, finding one held, lets go of all and waits for that one holding none (`inTurnsTryOnce`). Two rows on one daemon give one key. The tests' lock-order check holds the keys ascending and fails a second take of a key held. |
| `definitionSlots` → `agentsMdTurns` → `reservation` | A definition push takes a slot and a files turn. The reservation inside a files turn is always a try, also used by file saves, skills and snapshots. |
| `pastedBotTurns` → `reservation` | Telegram attach takes the pasted handle’s turn before reserving its agent. |
| `appAccountLocks` → `reservation` | App install or update tries the agent inside its account turn. |
| `operatorFanout` → `reservation` → `agentsMdTurns` | The operator profile sync retries a refused reservation later. |
| `vaultChains` → `grantChain` | A vault change takes the grant turn. |
| `classQueues` → `classQueues` | A move between classes takes distinct class IDs in ascending order. |
| `limitsAfterRestart` → `limitApplies` | The startup pass applies limits one agent at a time. |
| `modelSlots` → `modelApplies` | The model service waits for a slot before applying an owed change. |

A rebuild resumed at boot and the retry pass each recheck the operation
and agent after reading runtime health. The rebuild reservation covers the
remaining steps. The operation records the hook attempt before the call
on the verified container. The readiness waiter checks the owed timestamp
and agent after its final wait. Move rollback keeps the reservation through
source verification, restart and handoff.

The one cycle is the reservation and `agentsMdTurns`, taken in both
orders. It cannot deadlock: the `agentsMdTurns` → reservation edge is
always a try, so a file save whose turn comes while a docs sync holds the
agent is refused ("Another operation is already running on this agent."),
not left waiting. No code waits for the reservation while it holds a keyed
lock's turn: the six waits (a docs sync owed, `src/api/routes.ts`; the
knock door, `channels/knocks.ts`; the budget sync, `lifecycle/memoryLimits.ts`;
the model waiter, `lifecycle/modelRuntime.ts`; an owed start,
`lifecycle/power.ts`; template tasks, `schedules/templateTasks.ts`) each run
outside any.

The rule for new code:

- Take the reservation with `whileBusy` or `markBusy` only: a try, which
  can nest in the documented orders. Never wait for it (`busyDone`,
  `freedWithin`) inside a keyed lock's turn, or inside a coalesced run
  that a holder of a keyed lock awaits: its holder may be waiting for that
  turn.
- Nest keyed locks only in the order above, outer first, and add a new
  edge here, keeping the keyed locks free of cycles (the reservation is the
  only lock allowed in both orders, because it never waits).
- Several keys of one keyed lock are taken in sorted order, as
  `inClassQueue` does.
- A keyed lock is not re-entrant: a holder that asks for its own key's
  turn waits for itself. `channelConfigTurns` refuses such an ask
  (`turnsHeld`, `ChannelConfigTurnNested`), and so does `limitApplies`
  (`limitsHeld`, `LimitsTurnNested`, HB-1622). The one ask for the same
  agent's limits turn made inside it on purpose is a class detach started
  by an edit's write (`agentEdits.ts`): `limitsAfterDetach` asks outside
  the turn held now, so it is queued behind it, and the edit awaits it
  only once that turn has ended.
