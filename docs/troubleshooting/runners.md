# Troubleshooting: Runners

Covers: runners, the other machines that host agents: connecting them, the agents on them, their tunnels, and the images copied to them.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Runners

### A runner agent's tile: "Its machine isn't answering — it may be asleep or offline"
- **Check:** Resources lists the runner as not answering; `ssh <user>@<runner> docker version`.
- **Cause:** the runner (often a laptop) is asleep, off or off the network. Older releases showed `{"error":"No debug gateway for this agent."}` or hung on "Loading…".
- **Fix:** wake the runner. Its agents come back by themselves; nothing is marked failed.
- **Fixed in:** `v2.123.0`
- **Code:** `src/providers/localDockerProvider.ts` — `isn't answering`; `src/api/console/consoleRoutes.ts` — `No debug gateway`

### An agent on a machine that is gone for good cannot be deleted, nor the machine removed
- **Symptom:** a laptop used as a runner died or was sold. Deleting its agent answered "Couldn't remove the agent's runtime — try Delete again in a moment." for ever, and Settings → Hosts → Remove answered "1 agent still run on this host — move or delete them first." Now Delete answers that the machine does not answer, and nothing was deleted.
- **Check:** Settings → Hosts → Check on that machine fails, and it will not come back. If it is only asleep or off the network, wake it and delete as usual.
- **Cause:** Delete removes the agent's container on its machine first, and a machine that is gone can never do that. There was no way to say so.
- **Fix:** upgrade, then Delete the agent: the page says what stays on that machine, and goes on once you confirm that it, by its name, is gone for good. The CLI: `hatchabot delete <agent> --machine-gone "<machine>"`. Once its agents are gone, or moved, remove the machine in Settings → Hosts. It is taken only while that machine does not answer, asked afresh each time; one that does removes the container itself.
  - **"… is on, but its Docker did not answer (…)":** something at that address takes connections, so the agent may be running there now, and Delete does not go on without it. Put right what the words in brackets say (start Docker there; `Permission denied`: its ssh key; a changed host key), then Delete. If the machine is gone and another one has its address now, take that one off the network for the minute the Delete takes.
  - **"Whether it is on cannot be tested from here":** that machine is reached through another one (ssh's `ProxyJump` or `ProxyCommand`), or by an address Hatchabot cannot test. Delete lets you go on without it, so look first whether it is only asleep, or its Docker not running: its agent would go on there.
  - **"… was interrupted by a restart and is being put right":** a rebuild or setup that was under way there waits for its machine. Once it does not answer, Delete goes on as above and ends that too.
  - **What stays there:** the agent's container and volume, named in the answer (and in the service's log, `agent.left_behind`), with its memory and the keys it was given. If somebody else has the machine now, change those keys: its AI source's, and any on its Data tab. The answer names the Google accounts it could use: their sign-in is on that volume too, so remove Hatchabot's app at https://myaccount.google.com/permissions for each (every agent that uses the account loses it), then connect the account again here. If its browser kept logins, sign out of those sites everywhere.
  - **Its memory:** the newest nightly backup may be the last copy you can reach. While the agent exists that one is kept however old it is; once it is deleted, it goes when it is 14 days old. Copy it elsewhere first if you want it.
  - **Its bot:** if the machine comes back, that container may start by itself and answer on the bot again. So the bot goes to no other agent here, and its token is forgotten. To use the bot again, make a new token in @BotFather (`/revoke`) and add that one: the old container's then stops working.
  - **If the machine comes back:** remove the container and volume there, with the `docker` commands the answer gave.
- **Fixed in:** `v2.213.0` (HB-2097).
- **Code:** `src/orchestrator/lifecycle/agentRecords.ts` — `remove`, `otherMachineOf`, `MACHINE_AWAY`; `src/orchestrator/coordination/operations.ts` — `buildCutOff`; `src/api/agents/lifecycleRoutes.ts` — `deleteAgent`; `src/providers/localDockerProvider.ts` — `reachable`; `web/app/panels.js` — `del`; `test/deleteGoneMachine.test.ts`

### The runner works from your terminal but the app says it is unreachable
- **Check:** `env -i HOME=$HOME docker -H ssh://<user>@<runner> version` on the Hatchabot machine.
- **Cause:** your shell has an ssh-agent (or a PATH) the service does not; on a Mac the runner's non-interactive PATH often lacks Docker.
- **Fix:** re-run the runner setup snippet (it writes a managed `~/.ssh/config` block with `IdentitiesOnly`); check no older hand-made `Host` block shadows it. See docs/runner-setup.md.
- **Fixed in:** —
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `IdentitiesOnly`

### A tcp:// runner is refused ("reached over TLS only"), or stopped answering after an upgrade
- **Check:** the runner's address starts `tcp://`; on the Hatchabot machine, `ls "${DOCKER_CERT_PATH:-$HOME/.docker}"` lacks `ca.pem`, `cert.pem` or `key.pem`; `docker -H tcp://<runner>:2376 --tlsverify version` fails.
- **Cause:** a `tcp://` runner is spoken to over verified TLS only. Plain `tcp://` carried every call, the agent's bot token among them, unencrypted to a daemon that checks nobody.
- **Fix:** use `ssh://user@host` (remove the runner and add it again), or set up TLS on that Docker daemon and put its client certificates in `~/.docker` (or `DOCKER_CERT_PATH` in the service's environment). See docs/runner-setup.md.
- **Fixed in:** `v2.169.0`
- **Code:** `src/providers/runnerEndpoint.ts` — `dockerConnArgs`, `tcpTlsProblem`

### Moving an agent to a runner fails with "pull access denied for hatchabot-runtime"
- **Check:** the agent is pinned to an image the runner does not have.
- **Cause:** before v2.33.3 the move found out only after stopping the agent.
- **Fix:** upgrade: the move checks first and offers to move on the runner's default image (its extra packages are then missing). Or install the image on the runner.
- **Fixed in:** `v2.33.3`
- **Code:** `src/orchestrator/lifecycle/agentEdits.ts` — `dropPin`

### After a move to another machine failed and was rolled back, the card says the agent runs a new AI source it does not have
- **Check:** the agent's source was changed before the move (a rebuild was due), the move was rolled back, and the card no longer offers the rebuild; its usage is counted under the new source.
- **Cause:** the target's build recorded its configuration as applied before the target had started; rolling back put the agent back on its source machine, whose container still runs the old source, but not its record.
- **Fix:** upgrade: an undone move puts back the record of what the source runs (its AI source, model and memory search engine). For an agent already affected, rebuild it.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/transfer/moveHost.ts` — `putBack`, `appliedBefore`; `src/store/store.ts` — `restoreAgentApplied`

### A runner was removed while a move from it was held, and "Put it back" then fails ("did not start there")
- **Check:** the agent's move is held under Alerts, and the machine it came from is no longer under Settings → Hosts.
- **Cause:** a runner could be removed as soon as no agent's record named it, but a held move still needs the machine it came from: Put back starts the agent's copy there.
- **Fix:** upgrade: removing a machine is refused while a move to or from it is not over. If it is already gone, choose "Try again" once the machine it was going to answers: that finishes the move there. The copy left on the removed machine is then removed by hand (`docker rm -f` and `docker volume rm` the agent's container and volume there).
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/machine/machineRoutes.ts` — `'/v1/hosts/:id'`; `src/orchestrator/machines/hosts.ts` — `inUse`; `src/orchestrator/transfer/moveHost.ts` — `recoverMoveHost`

### A pinned agent moved "on the runner's default image" lost its image after a restart undid the move
- **Check:** the move was made with "use the runner's default image" (`--drop-pin`), Hatchabot restarted during it, the move shows "interrupted by a restart and undone", and the Image list on the agent's Advanced tab no longer names its image.
- **Cause:** the pin was dropped before the move was recorded, so the rollback after the restart put the agent back on its machine without it; its next rebuild used the default image and lost the extra packages.
- **Fix:** upgrade: the pin is dropped by the move itself and put back whenever the move is undone. For an agent already affected, pin it to its image again (its Advanced tab, under Runtime), then rebuild.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/transfer/moveHost.ts` — `keepPin`, `droppedImage`; `src/api/data/transferRoutes.ts` — `'/v1/agents/:id/move-host'`

### An agent moved while stopped is missing tools after its first start on the new machine
- **Check:** the agent was STOPPED when it was moved; it keeps an `~/.openclaw/on-rebuild.sh`, and its Setup log has no `rebuild_hook.ran` (or `.failed`) after the move.
- **Cause:** tools installed outside the agent's home come from the image and are put back by its rebuild hook, which a move ran only for an agent that was running.
- **Fix:** upgrade: the hook is owed to the new container and runs at its next start (or wake). For an agent already affected, rebuild it.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/transfer/moveHost.ts` — `completeOnTarget`; `src/orchestrator/provisioning/readiness.ts` — `runOwedRebuildHook`; `src/store/store.ts` — `setRebuildHookDue`

### A runner agent cannot move to OpenClaw 2026.8 or newer, or a current agent cannot move to a runner: "has no embedding engine and the shared service is unavailable: it runs on a runner"
- **Check:** the error names a runner; or the agent's engine row says "built on its own engine — it runs on a runner"; Settings → Hosts → Check on the runner shows an older OpenClaw than this machine.
- **Cause:** from OpenClaw 2026.8 an image carries no memory search engine of its own, and before v2.147.0 the one memory search service was on the main machine, out of a runner's reach. Runner agents stayed on 2026.7 images, and no 2026.8+ agent could be built on a runner. The move check across the 2026.8 line was also inverted (it refused moving up and let a move down through).
- **Fix:** upgrade. Each runner runs its own memory search service, which starts with the first agent built there (or Settings → Hosts → the runner's Memory search → Start; `hatchabot embedder start --host <runner>`). To move a runner agent to the current OpenClaw: Settings → Hosts → Check on the runner → **Update image** (a few minutes), then rebuild the agent. The first build there copies the model over, which takes a minute or two.
- **Fixed in:** `v2.147.0`
- **Code:** `src/orchestrator/memorySearch/memorySearch.ts` — `embedderFor`; `src/providers/localDockerProvider.ts` — `pushEmbedKeys`; `src/openclaw/compatibility.ts` — `moveCrossesDown`

### Install image fails after 15 minutes: "Timed out copying the image to the runner", or the button says it failed while the copy goes on
- **Check:** Tailscale relays instead of connecting directly (`tailscale ping <runner>` says "via DERP"); the image is over 2 GB (`docker image ls hatchabot-runtime`).
- **Cause:** before v2.147.1 the copy was one web request with a fixed 15-minute limit, and it was sent uncompressed. A relayed link moves 2 GB more slowly than that, and a browser or proxy can drop a request held open that long while the copy carries on.
- **Fix:** upgrade. The copy is compressed and runs in the background; the runner's row shows how far it has come. It is stopped only when nothing has moved for 3 minutes. A direct Tailscale connection (both machines on the same network, or UDP allowed) is much faster.
- **Fixed in:** `v2.147.1`
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `installRuntimeImage`, `stallMs`; `web/app/hosts.js` — `followImageCopy`

### A runner's agents run, but Check says "runtime image missing" (a rebuild there would fail)
- **Check:** `docker -H <runner> image inspect hatchabot-runtime:latest` fails, while `docker -H <runner> ps` shows the agents' containers on an image with no such tag.
- **Cause:** something on the runner moved or removed the `hatchabot-runtime:latest` tag. A known way: installing Hatchabot itself on the runner's Docker and uninstalling it again. The install points `:latest` at its own image, and the uninstall removes that tag as its own.
- **Fix:** Settings → Hosts → Check → **Install image**. Or put back the tag the agents were built on: `docker -H <runner> tag <their image id> hatchabot-runtime:latest`. Don't install a second Hatchabot on a machine that is already a runner.
- **Fixed in:** —
- **Code:** `scripts/uninstall.sh` — `keeping $img`; `src/providers/resolveProvider.ts` — `pingRunner`

### A runner agent shows as running although its container stopped or is gone
- **Check:** `docker ps -a` on the runner against the app's state.
- **Cause:** the two-minute health sweep looked providers up by name and skipped every runner agent.
- **Fix:** upgrade.
- **Fixed in:** `v2.134.0`
- **Code:** `src/orchestrator/lifecycle/reconcile.ts` — `Providers`

### After "Move to another Hatchabot" failed with a gateway or server error (502, 503, 504), the agent runs on both machines, or two agents answer on one bot
- **Check:** the move's error named an HTTP status such as "Gateway Timeout" and said "Your agent is unchanged", yet the other Hatchabot lists the agent RUNNING, and this one runs it too.
- **Cause:** before v2.152.0 any error answer to the other Hatchabot's import was taken as proof it had rolled back, and the agent was restarted here at once. A proxy in front of it answers 502/503/504 when a long import outlasts its timeout, while the import goes on to finish and poll the same Telegram bot.
- **Fix:** stop one of the two copies now (keep the one that is healthy there, then delete this one), and upgrade. Since v2.152.0 a gateway or server error makes the source ask the destination before restarting. The source stays stopped and is marked moved when the agent arrived. An unconfirmed move stays stopped. The unreleased fix for resent restores also checks after a worded refusal.
- **Fixed in:** `v2.152.0`
- **Code:** `src/orchestrator/transfer/migrate.ts` — `isDefiniteRefusal`, `migrateAgent`

### "The agent runtime is missing — tap Retry to rebuild it." right after a move to another machine
- **Check:** the agent was just moved, its container runs on the new machine, but it shows failed with that message; its trail has `reconcile.runtime_missing` just after the move finished.
- **Cause:** a reconcile sweep asked the old machine for the agent's status, and the move finished while that question was pending; the old machine's "not here" was taken as current.
- **Fix:** upgrade. On an older version the agent is fine on its new machine: Retry or Rebuild clears it.
- **Fixed in:** `v2.153.0`
- **Code:** `src/orchestrator/lifecycle/reconcile.ts` — `reconcileAgents`

### A move or snapshot "succeeded" but the agent's memory is empty
- **Check:** the agent's volume on the machine it was exported from does not exist (`docker volume inspect <slug>-vol`).
- **Cause:** exporting a missing volume created an empty one and copied that.
- **Fix:** upgrade; restore from a snapshot or backup.
- **Fixed in:** `v2.153.0`
- **Code:** `src/providers/localDockerProvider.ts` — `exportState`; `src/orchestrator/transfer/moveHost.ts` — `moveInner`

### Memory search returns 401 for an agent after a failed move
- **Check:** the move said "rolled back", and the agent's recall or memory index fails with 401 from the memory search door.
- **Cause:** the move made keys for the target machine, and the rollback restarted the source container with its old key, which the source's door no longer listed.
- **Fix:** upgrade; until then, rebuild the agent.
- **Fixed in:** `v2.153.0`
- **Code:** `src/orchestrator/transfer/moveHost.ts` — `moveAgentToHost`

### Agents built on a runner die with "exec format error" after Install image
- **Check:** `docker info --format '{{.Architecture}}'` differs between this machine and the runner.
- **Cause:** Install image copied this machine's image, built for its own CPU, to a runner with a different CPU.
- **Fix:** upgrade and run Install image again; the runner pulls the published multi-arch image. If no image is published for that version, update OpenClaw to a released version first.
- **Fixed in:** `v2.153.0`
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `installRuntimeImage`

### Install image fails with "The copy stopped moving" near the end
- **Check:** the progress had reached about the full size before the failure.
- **Cause:** the 3-minute stall timer kept running while the runner unpacked the last layers after the send ended.
- **Fix:** upgrade, then Install image again.
- **Fixed in:** `v2.153.0`
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `installRuntimeImage`

### After removing a runner, its containers are still running on it
- **Check:** `docker ps` on that machine shows `<prefix>-embedder`, `<prefix>-embed-door` or `…-browser`.
- **Cause:** before this fix, removing a runner only deleted its record. Now it cleans up when the runner answers, and warns when it can't.
- **Fix:** on that machine, `docker rm -f` those containers, then `docker volume rm <prefix>-embed-model <prefix>-embed-keys` and `docker network rm <prefix>-embed`.
- **Fixed in:** `v2.153.0`
- **Code:** `src/api/machine/machineRoutes.ts` — `'/v1/hosts/:id'`; `src/orchestrator/machines/hosts.ts` — `remove`

### A runner was removed without a warning, but its `<prefix>-embed-keys` volume is back on it
- **Check:** `docker volume ls` on that machine shows `<prefix>-embed-keys` (and no `<prefix>-embedder` container) after the removal said nothing was left there; the service log may show `embedder.keys_push_failed` for that host just after.
- **Cause:** a copy of the memory search keys to the runner that was under way, or waiting, when the runner was removed went on after the removal, and made the key volume again with the retired engine key in it.
- **Fix:** upgrade; removal drops a waiting copy, makes no new one while it runs, and lets the one under way finish before it removes the volumes. On older versions, `docker volume rm <prefix>-embed-keys` on that machine.
- **Fixed in:** `v2.171.0`
- **Code:** `src/embedder/embedder.ts` — `remove`, `syncKeys`, `#pushKeys`

### On a runner with rootless Docker, its memory search will not start ("embed door failed … cannot assign requested address"), or its agents cannot reach it
- **Check:** `docker info --format '{{.SecurityOptions}}'` on the runner includes `name=rootless`.
- **Cause:** the rootless rules (a door on loopback, agents reaching the machine at the rootless network's host address) applied only to this machine's daemon. A rootless runner's door was published on its bridge address, which exists only inside the rootless namespace, and `host.docker.internal` in its agents pointed into that namespace too.
- **Fix:** upgrade; a runner's daemon is asked whether it is rootless, and the same rules apply there. Then Start the runner's memory search in Settings → Hosts and rebuild its agents, so they get the new host address. `HATCHABOT_DOCKER_ROOTLESS` speaks for this machine only. The agents reach the door through the rootless network's host address only when the runner's rootless Docker lets containers reach its loopback, which is off by default: set `DOCKERD_ROOTLESS_ROOTLESSKIT_DISABLE_HOST_LOOPBACK=false` for its Docker service, as for this machine (docs/shared-host.md). Without it the door starts and reports healthy, but the agents' memory searches fail.
- **Fixed in:** `v2.171.0`
- **Code:** `src/providers/localDockerProvider.ts` — `rootless`, `hostGatewayAddress`, `hostAliasTarget`, `hostAddressForAgents`

### Runner agents can't reach the embedding server set in HATCHABOT_EMBED_URL
- **Check:** `HATCHABOT_EMBED_URL` is set and memory search fails only on runner agents.
- **Cause:** runner agents were handed this machine's external server address.
- **Fix:** upgrade and rebuild them; they use the runner's own service.
- **Fixed in:** `v2.153.0`
- **Code:** `src/orchestrator/memorySearch/memorySearch.ts` — `embedderForProvision`

### Start says "… was interrupted, and … isn't answering. Choose what to do on its page first (Alerts)."
- **Check:** the agent is under Alerts with ⏸; `GET /v1/operations?agentId=<id>` shows an operation with `status: "held"`.
- **Cause:** a move to another machine was cut off by a restart after the agent was recorded on the target, and the target didn't answer when Hatchabot came back. It won't guess with a machine it can't see.
- **Fix:** bring the other machine back and press "Try again when … is back", or press "Put it back on …" (refused while the copy there may already be running).
- **Fixed in:** `v2.154.0`
- **Code:** `src/orchestrator/transfer/moveHost.ts` — `resumeMoveHost`, `recoverMoveHost`

### An agent's Setup log says "moved to another host" instead of the machine's name
- **Check:** the `agent.moved` event has `to` but no `toName`.
- **Cause:** the label read `toHost`, which the event never carried.
- **Fix:** upgrade; moves made from v2.154.0 on name the machine. Older lines still say "another host".
- **Fixed in:** `v2.154.0`
- **Code:** `src/orchestrator/health/eventLabels.ts` — `eventLabel`

### A runner's image copy shows "interrupted by a restart"
- **Check:** `GET /v1/hosts/<id>/install-image` returns `interrupted: true`.
- **Cause:** Hatchabot restarted while copying the image; the copy's processes ended with it.
- **Fix:** click **Install image** (or **Update image**) on the runner's row again; copying is repeatable.
- **Fixed in:** `v2.155.0`
- **Code:** `src/orchestrator/lifecycle/operationsResume.ts` — `resumeOperations`

### `hatchabot move`/`rehost`/`restore` (or the page) says the move started, then nothing seems to happen
- **Check:** `hatchabot ops <agent>` (or the agent's tile and Working on line) shows it running with step n of m; `GET /v1/operations/<id>`.
- **Cause:** since v2.156.0 these run on the server in the background; the request answers as soon as the operation begins.
- **Fix:** wait and watch it there; one that waits for you needs `hatchabot ops recover <op-id> <action>` or the button under Alerts. Scripts that need the old blocking answer add `?wait=1`.
- **Fixed in:** `v2.156.0`
- **Code:** `src/orchestrator/coordination/operations.ts` — `runInBackground`

### Adding another Hatchabot server does nothing
- **Check:** a name, address or token field is empty, and no message appears.
- **Cause:** the form wrote its error into the AI tab's error line, which is hidden on that tab.
- **Fix:** fill in all three fields, or upgrade. The form is now under Settings → Advanced → Other Hatchabot servers and shows its errors under it.
- **Fixed in:** `v2.157.0`
- **Code:** `web/app/moves.js` — `addPeer`

### A failed move says the copy on the other machine "couldn't be cleaned up", and Start is refused
- **Check:** the agent's page or Alerts shows a held "Move to …" whose outcome says its copy there could not be removed; `hatchabot ops <agent>` lists the choices `remove-copy` and `copy-removed`; `docker ps` on the other machine may still list the agent's container.
- **Cause:** the move failed, and the copy it had started on the other machine could not be removed or confirmed stopped (its machine hung or stopped answering). Starting the agent where it was would let two copies answer the same bot. Before v2.160.0 the move was recorded as failed, which is over, so Start and wake were allowed while that copy might still run.
- **Fix:** choose **Remove the copy on …** once that machine answers; or remove the container there yourself (`docker rm -f` on the agent's container) and choose **I removed the copy on …** — checked when the machine answers, taken at your word when it does not. Either starts it where it was if it was running. From the CLI: `hatchabot ops recover <op-id> remove-copy`.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/transfer/moveHost.ts` — `orphanChoices`, `settleOrphan`, `putBack`

### A move to another Hatchabot says "This server's runtime image is OpenClaw 2026.9.6, older than the agent's 2026.9.6-rc.1"
- **Check:** the agent runs a release candidate (`-rc.N`, `-beta.N`) and the destination runs that version's final release or later.
- **Cause:** versions were compared number by number, so "rc.1" read as a later build than the release it comes before.
- **Fix:** upgrade the sending Hatchabot: since v2.160.0 a prerelease sorts before its release, and a numbered build ("-2") after it.
- **Fixed in:** `v2.160.0`
- **Code:** `src/openclaw/releaseLabel.mjs` — `versionBehind`

### A new runner never connects ("Permission denied (publickey)") when your home folder's name has a space
- **Check:** in `~/.ssh/config`, the block under `# agentclaw-runner: <host>` has an `IdentityFile` line whose path has a space and no quotes around it.
- **Cause:** ssh reads an unquoted space as the end of the value, so it looked for a key file that does not exist.
- **Fix:** put the path in double quotes by hand: `IdentityFile "<path>"` (a block already there is never rewritten, and a runner with agents on it cannot be removed and added again). A block that old is not in the layout setup writes now either: **Check** on the runner says so; see "is not in the layout setup writes now" below.
- **Fixed in:** `v2.160.0` (#153); said on **Check** — `v2.211.0` (HB-0371)
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `sshConfigPath`, `ensureSshConfigBlock`

### An agent made while its runner was being removed points at a machine Hatchabot no longer knows
- **Check:** the agent's tile names no machine or says it cannot be reached, Start fails with "No such host", and Settings → Hosts no longer lists the runner it was made on; it was made (or imported, or moved there) while that runner was being removed.
- **Cause:** removing a runner checked it was empty, then waited on the runner (does it answer, what does it run) before deleting it; an agent placed there during that wait was left on a host that was gone.
- **Fix:** delete the stranded agent and make it again on a machine that exists. Up to v2.212.0 that Delete was refused ("Couldn't remove the agent's runtime"): upgrade, and it asks whether to go on without the machine (HB-2097). Since the fix a runner being removed takes no new agent ("That host is being removed."), a move to it checks it is still there before it starts, and the removal looks again before it touches the runner and just before it deletes it, and stops if an agent arrived.
- **Fixed in:** `v2.171.0`
- **Code:** `src/api/machine/machineRoutes.ts` — the `'/v1/hosts/:id'` delete route; `src/orchestrator/machines/hosts.ts` — `remove`, `beginRemoval`; `src/orchestrator/machines/hostProviders.ts` — `removingHosts`; `src/orchestrator/transfer/transfer.ts` — `importAgent`; `src/orchestrator/transfer/moveHost.ts` — `moveAgentToHost`

### A second runner on the same machine, at the default port, is reached on the first one's port
- **Check:** `ssh -G <runner-host> | grep -E '^(port|user) '` on the Hatchabot machine shows the port (or user) of an address added earlier, and `~/.ssh/config` has a `Port` or `User` line under `# agentclaw-runner: <host>`.
- **Cause:** the managed block is one per hostname, and it kept the port and user of the first address added for that machine; a later address with no port (or no user) inherited them.
- **Fix:** by hand (a block already there is never rewritten): the `Port` and `User` lines under that marked block were written for the address the runner was first added with, and Hatchabot passes both from the address on every call. If nothing of yours relies on them (a plain `ssh <host>` of your own, say), delete them; if something does, keep them, and give the other address its port and user in full. Then **Check** the runner. New blocks carry neither. Add and **Check** do not say a `Port` or `User` line is there: it is yours to keep or drop.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `ensureSshConfigBlock`, `writeSshConfigBlock`

### A runner fails with "Too many authentication failures" or a host-key prompt though the managed block says `IdentitiesOnly yes`
- **Check:** `ssh -G <runner-host> | grep -E '^(identitiesonly|stricthostkeychecking) '` prints `no` or `ask`; in `~/.ssh/config` a `Host *` (or another block matching the runner) comes before `# agentclaw-runner: <host>`.
- **Cause:** ssh keeps the first value it reads for each option, and the managed block was added at the end of the file, below the person's own defaults.
- **Fix:** by hand (a block already there is never rewritten, and a runner with agents on it cannot be removed and added again): move the marked block, `# agentclaw-runner: <host>` with the `Host <host>` line under it and its `IdentityFile`, `IdentitiesOnly` and `StrictHostKeyChecking` lines, to the top of `~/.ssh/config`, above the first `Host` or `Match` line and any setting of yours, and put a line `Host *` right after it, so what follows still applies to every host. Move only those lines: a line of yours under them stays where it is, with a `Host <host>` line of its own above it, so it is still read for that machine only; never take a `Host`, `Match` or `Include` line of yours along. A `Port` or `User` line in the block was written for the address the runner was first added with: if you rely on it, keep it (see the entry above). Then look with `ssh -G <host>` and **Check** the runner. After the upgrade, a runner added new gets its block at the top this way, and since HB-0371 Add and **Check** say when a block is below settings of yours.
- **Fixed in:** `v2.171.0`; said on Add and **Check** — `v2.211.0` (HB-0371)
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `writeSshConfigBlock`, `checkSshConfigBlock`

### "docker: command not found" over ssh to a runner whose ~/.bashrc stops non-interactive shells
- **Check:** on the runner, `grep -n 'agentclaw: docker on PATH' ~/.bashrc` shows the line below a `case $- in *i*) ;; *) return;; esac` (or `[ -z "$PS1" ] && return`); `ssh <user>@<runner> 'echo $PATH'` lacks `/usr/local/bin`.
- **Cause:** the setup snippet appended its PATH line to the end of `~/.bashrc`, below the guard that returns early for the non-interactive shell ssh runs commands in.
- **Fix:** on the runner, by hand: move the two lines, `# agentclaw: docker on PATH for non-interactive ssh` and the `export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"` under it, to the very top of `~/.bashrc`, outside any `if` or function, and keep one pair of them. If they were inside an `if` or a function, check that block still makes sense without them. Since HB-0371, pasting the setup snippet again prints a `NOTE:` saying this when they are not at the top; it never rewrites a `~/.bashrc` that has them.
- **Fixed in:** `v2.171.0`; the NOTE — `v2.211.0` (HB-0371)
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `runnerSetupSnippet`

### Add or Check says the ssh block Hatchabot wrote for a runner "is not in the layout setup writes now"
- **Check:** the runner's row on Settings → Hosts says it, after Add or **Check**, whether or not Docker answered, with the reason in brackets: a `Host`, `Match` or setting of yours above the block, which ssh reads first; no `Host *` line (or another runner's block) right after it; the mark there more than once; or its lines not as setup writes them. `ssh -G <host>` shows what ssh reads for it.
- **Cause:** a runner set up before v2.171.0 had its block appended to the end of `~/.ssh/config`, with the `User` and `Port` of its address; or the block was edited since. Hatchabot never rewrites a block that is there: lines of yours above, in and below it can change what moving it means for other hosts, so the move is yours.
- **Fix:** as the message says: move the marked block, `# agentclaw-runner: <host>` with the `Host <host>` line under it and its `IdentityFile`, `IdentitiesOnly` and `StrictHostKeyChecking` lines, to the top of `~/.ssh/config`, above the first `Host` or `Match` line and any setting of yours, and put a line `Host *` right after it, so what follows still applies to every host. Keep a `Port` or `User` line in it if you rely on it, and leave lines of yours under it in a `Host <host>` block of their own. Then **Check** the runner: once the marked block is above every `Host`, `Match` and setting of yours, with a `Host *` line (or another runner's block) right after it, nothing is said, with or without setup's comment line `# (end of that block: …)` before the `Host *`, and with or without a `User` or `Port` line in it. A block fixed by hand as v2.171.0's playbook said (pasted at the top, `Host *` after it) passes too. "Could not read `~/.ssh/config` to check the ssh block" means the account Hatchabot runs as cannot read it: check the file's owner and mode.
- **Fixed in:** `v2.211.0` (HB-0371)
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `checkSshConfigBlock`, `sshBlockAdvice`, `ensureSshConfigBlock`; `src/orchestrator/machines/hosts.ts` — `add`; `src/api/machine/machineRoutes.ts` — the `'/v1/hosts/:id/ping'` route; `web/app/hosts.js` — `showRunnerSetupWarning`

### Install image says it failed ("exit ?/0"), but the runner has the image
- **Check:** the error is `exit ?/0`; **Check** on the runner then finds the runtime image.
- **Cause:** the runner finished loading the image a moment before this machine's `docker save` closed, and the copy was judged (and the sender killed) without waiting for its exit.
- **Fix:** upgrade; until then, **Check** the runner: the image is there and usable.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `installRuntimeImage`

### With HATCHABOT_SSH_DIR set, a new runner never connects
- **Check:** `HATCHABOT_SSH_DIR` in `.env` names a folder other than `~/.ssh`; that folder holds `agentclaw_runner` and a `config` with the runner's block, and `~/.ssh/config` does not include it.
- **Cause:** the key and the block are written there, but ssh (for Docker and for the console's tunnel) reads only `~/.ssh/config`.
- **Fix:** unset `HATCHABOT_SSH_DIR` (it is a setting for tests) and set the runner up again, or put `Include <that folder>/config` at the top of `~/.ssh/config`. Then **Check** the runner.
- **Fixed in:** `v2.171.0` (listed as a setting for tests)
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `sshDir`; `src/config/envCatalog.ts` — `HATCHABOT_SSH_DIR`

### A removed runner still has a stopped `hatchabot-io-…` container, holding an agent's archive
- **Check:** on the machine that was a runner, `docker ps -a --filter label=hatchabot.oneshot` lists an exited `…-io-…` container. It was stopped by Docker (a `docker stop`, a daemon restart, the machine powering off) during a restore or a move, and the runner was removed from Hatchabot before the next sweep.
- **Cause:** such a one-shot keeps its copy of the agent's archive (`/tmp/s.tgz`). The sweep that removes finished one-shots every 10 minutes visits only the runners Hatchabot knows, and removing a runner did not sweep it first.
- **Fix:** `docker rm -f` it on that machine. Since the fix, removing a runner that answers removes its finished one-shots, and says so when it cannot.
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/machine/machineRoutes.ts` — `'/v1/hosts/:id'` (DELETE); `src/orchestrator/machines/hosts.ts` — `remove`; `src/providers/localDockerProvider.ts` — `sweepOneShots`

### Adding two runners at once on a new install: one setup never finishes
- **Check:** this machine had no runner key yet (`~/.ssh/agentclaw_runner` absent), and two runners were added at the same moment (two tabs, or the Hatchabot agent and the page); one of them stays on its first step, and `ps` shows an `ssh-keygen` for `agentclaw_runner` waiting.
- **Cause:** each setup saw no key and ran `ssh-keygen` on the same file. The second one found the first's key and asked whether to overwrite it, with nobody to answer.
- **Fix:** upgrade; on an older version restart the service, then add the runner again (the key the first made is used). Since the fix one setup makes the key and the other waits for it; the key is made under another name and moved into place, and `ssh-keygen` is stopped after a minute. Two Hatchabot processes making it at once (a service and `hatchabot` on the command line) keep the first key put in place; the one that finds the other's key there reads the public half out of that private key, and writes `agentclaw_runner.pub` again when it does not match. Otherwise `agentclaw_runner.pub` is used as it is, and read out of the private key only when it is missing (if `ssh-keygen -y` fails then with the file there, the file is used and the journal says `runner_key.public_unchecked`). The key is written to the disk before it is put in place, so the one there is never cut short; on a filesystem with no hard links it is renamed into place under `agentclaw_runner.lock`, only if no key is there (a lock left over 10 seconds by a stopped process is taken over; one taken by mistake is put back only where no other lock is, and a setup whose lock was taken starts over rather than put its key beside another's). A key there that does not read, with no `agentclaw_runner.pub` beside it, fails with "the runner key … cannot be read … remove … and add the runner again": do that, and give runners set up with the old key the new public key.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `ensureRunnerKey`, `makeRunnerKey`, `renameIfAbsent`, `publicHalf`, `readPublic`

### A move or a restore resumed after a restart failed on a runner, and its one-shot was gone
- **Check:** the service had just restarted, the operation was on a runner, and that runner's clock is behind this machine's (`date -u` on both). The failure names a one-shot (`hatchabot-io-…`, `hatchabot-vx-…`) that no longer exists.
- **Cause:** at start the app removes leftover one-shots that never ran, and told them apart by when they were made: before this process started. That compared the runner's clock with this machine's, so on a runner running behind, one the restarted process had just made looked older and was removed. On a runner running ahead, a real leftover was kept.
- **Fix:** upgrade: each one-shot carries a label naming the process that made it. Only those another process made over 5 minutes ago are removed, timed by the Docker daemon's own clock, so another process (a CLI command) can be making one meanwhile. Every one stays, whatever their state (made, finished or dead) and whichever process made it, until 5 minutes after it finished (or, never run, was made): a call may still be reading what one left, however long it ran. This runs at start and every 10 minutes, so a crashed process's are gone within minutes. A nightly backup's, while that run is going, is left alone. On an older release, keep the runners' clocks right (NTP), then run the operation again.
- **Fixed in:** `v2.178.0`
- **Code:** `src/providers/localDockerProvider.ts` — `sweepOneShots`, `ONESHOT_PROCESS_LABEL`, `ONESHOT_STALE_MS`, `#idleLongAgo`; `src/index.ts` — `sweepOneShots`

### Install image on a runner: two copies run at once, or a failed copy leaves `docker save` running
- **Check:** after you click Install image twice (or from two tabs), the runner receives the image twice. Or `ps` on this machine shows a `docker save` long after an image copy failed.
- **Cause:** the route checked for a copy under way only after two awaits, so two requests could each start one. And a `docker load` that failed early left `docker save` stuck writing to its pipe.
- **Fix:** upgrade. Until then, click once. `pkill -f 'docker save'` (or restarting the service) clears a stuck copy.
- **Fixed in:** `v2.164.2`
- **Code:** `src/api/machine/machineRoutes.ts` — `/v1/hosts/:id/install-image`; `src/orchestrator/machines/imageInstalls.ts` — `imageCopies`; `src/orchestrator/machines/runnerSetup.ts` — `installRuntimeImage`

### A runner added through an ssh config alias shows as offline
- **Symptom:** Add or Check says the runner answers, but its agents say "Its machine isn't answering — it may be asleep or offline".
- **Check:** `ssh -G <alias>` shows another hostname or port, or a proxyjump, and `docker -H ssh://<alias> version` works.
- **Cause:** the reach probe connected to the name as written, on port 22.
- **Fix:** upgrade; before that, register the runner as `ssh://user@<real address>:<port>`.
- **Fixed in:** `v2.191.0` (HB-1057).
- **Code:** `src/providers/localDockerProvider.ts` — `sshReachProbe`, `sshRoute`

### Install image to a runner: "Could not tell which CPU … runs on"
- **Symptom:** Install image answers `Could not tell which CPU that runner runs on (docker info did not say), so nothing was copied`, or, from `v2.193.0`, `Could not tell which CPU this machine's image is built for (docker image inspect did not say)` (before it, `… this machine runs on …`). Before the fix, agents on a runner of the other CPU failed to start after an install (`exec format error`).
- **Check:** run `docker info` on the runner and look at the Architecture line; on this machine, `docker image inspect --format '{{.Architecture}}' hatchabot-runtime:latest` (or the image `HATCHABOT_IMAGE` names).
- **Cause:** the install copied the image even when one side's CPU could not be read.
- **Fix:** try again once Docker answers on both. Before upgrading, check that both CPUs match before Install image.
- **Fixed in:** `v2.191.0` (HB-0976).
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `installRuntimeImage`; `src/providers/imageCopy.ts` — `dockerArch`

### A tool from an extra package is missing on a runner with another CPU
- **Symptom:** after Install image to a runner on another CPU, a tool from this machine's extra packages is missing there, though the install said it succeeded.
- **Check:** this machine's default image has extra packages, and the runner's `docker info` Architecture differs from this machine's.
- **Cause:** a runner on another CPU gets the published image, and the extra packages were not built onto it.
- **Fix:** upgrade and install again; after upgrading, when this machine's packages can't be read just then it installs nothing and says `try again in a moment`. Before, pin the agent to a candidate built on that runner.
- **Fixed in:** `v2.191.0` (HB-1062).
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `installRuntimeImage`; `src/providers/imageCopy.ts` — `buildOn`; `src/orchestrator/machines/imageInstalls.ts` — `createImageInstalls`

### Install image refused: "cannot read the data of …agents already on 2026.8 or newer"
- **Symptom:** Install image answers `This machine's image runs OpenClaw 2026.7…, which cannot read the data of agents already on 2026.8 or newer that would run it as <image> on <runner>'s Docker (on <machine>: <agents>; …)` (before HB-2032: `… of <runner>'s agents already on 2026.8 or newer (…)`). Before the fix, those agents' rebuilds failed after the install.
- **Check:** this machine's default image runs OpenClaw older than 2026.8, and the agents named already run 2026.8 or newer. Each is named under the machine it was counted on: the runner, the runner added again under another address (the same Docker), the machine a moving agent is leaving, or the one an import or a move is bringing it onto.
- **Cause:** OpenClaw 2026.8 changed its data; an older one can't read it.
- **Fix:** make this machine's default 2026.8 or newer first (Settings → Advanced → Runtime images), then install. Before upgrading, pin those agents first.
- **Fixed in:** `v2.191.0` (HB-1061).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `strandedFollowers`; `src/orchestrator/machines/imageInstalls.ts` — `createImageInstalls`; `src/orchestrator/machines/tagPublish.ts` — `followerSitesOf`

### Install image refused: "the OpenClaw version of … could not be read", or "… has no container while its data is still there"
- **Symptom:** Install image answers `This machine's image runs OpenClaw 2026.7…, which cannot read the data of agents already on 2026.8 or newer, and the OpenClaw version of <agent> on <runner> could not be read. Nothing was installed: <runner> keeps its image.`, or `…, and <agent> on <runner> has no container while its data is still there, so the OpenClaw it last ran is not known. Nothing was installed…`. Before the fix, Install went ahead whenever Docker on the runner gave no version for an agent's container (a busy daemon's timeout reads the same as a removed container). If that agent was already on 2026.8 or newer, its next rebuild could not read its data.
- **Check:** this machine's default image runs OpenClaw older than 2026.8. On the runner, `docker inspect -f '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}' <the agent's container>` fails or prints nothing; `docker volume ls` shows whether its volume (`<container>-vol`) is still there.
- **Cause:** a follower whose version could not be read was counted as safe for an older image. Only Promote asked for every follower's version.
- **Fix:** "could not be read": install again once Docker on the runner answers. If it keeps happening while Docker answers, rebuild that agent, or pin it to an image of its own. "No container while its data is still there" (its containers removed, as `docker system prune -a` does, with the volumes kept): make this machine's default 2026.8 or newer first, then install. That image goes in whatever the agents' data is. Or, while the runner still has an image, Retry the agent so that its container is made again, or delete it, then install again. Agents with no container and no volume (a runner whose Docker was reinstalled) have nothing to strand, and do not hold Install up. Nor do agents being deleted, or ones whose first setup failed and was cleaned away. Before upgrading, check each agent's version on the runner as above before installing an older image.
- **Fixed in:** `v2.211.0` (HB-2031).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `strandedFollowers`; `src/orchestrator/machines/tagPublish.ts` — `judgeFollower`, `unreadFollower`, `UnknownFollowerVersion`; `src/orchestrator/machines/imageInstalls.ts` — `createImageInstalls`

### A removed runner stays busy, and its image install's progress is gone
- **Symptom:** after removing a runner while Install image was copying to it, the runner's disk and network stay busy for a long time, and the copy's status answers "Not found".
- **Check:** Activity shows an install-image for that runner, then a host.removed while it ran; on this machine a `docker save` or `docker -H … load` is still running.
- **Cause:** removing a runner did not check for an image copy under way.
- **Fix:** before upgrading, wait for the copy to end, or restart Hatchabot to end it, then remove the leftover image on the runner by hand. After upgrading, removal says `The runtime image is being installed on this host — wait for Install image to finish (its row shows how far it has come), then remove it.`
- **Fixed in:** `v2.191.0` (HB-1025).
- **Code:** `src/orchestrator/machines/hosts.ts` — `inUse`, `createHosts`; `src/orchestrator/machines/imageInstalls.ts` — `underWay`; `src/api/machine/machineRoutes.ts` — `'/v1/hosts/:id/install-image'`

### After Drain, an agent that moved away shows Stopped
- **Symptom:** after draining a runner, an agent shows Stopped though it had just moved to another machine and still answers there; its budget pause is lost.
- **Check:** the agent's timeline shows a finished move to another machine, then a stop from the drain at about the same time; its old container is still on the drained runner.
- **Cause:** the drain stopped agents from a list taken once at its start.
- **Fix:** before upgrading, start the agent again (it runs where it is now) and remove its old container on the drained runner. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-0904).
- **Code:** `src/orchestrator/machines/hosts.ts` — `drain`

### Two runners are listed with the same address
- **Symptom:** Settings → Hosts lists two runners whose addresses differ only by a trailing slash or capital letters.
- **Check:** both rows were added within seconds of each other.
- **Cause:** the lock against two Adds at once used the address as typed.
- **Fix:** before and after upgrading, remove the row that has no agents on it.
- **Fixed in:** `v2.191.0` (HB-1119).
- **Code:** `src/orchestrator/machines/hosts.ts` — `endpointKey`, `add`; `src/api/machine/machineRoutes.ts` — `'/v1/hosts'`

### No agent console opens on one runner
- **Symptom:** every agent console on one runner fails with "The agent's gateway did not answer.", while its agents run.
- **Check:** the runner's address is ssh://user@<alias with an underscore>.
- **Cause:** the console tunnel's address check refused an underscore that Add accepts.
- **Fix:** before upgrading, use the runner's hostname or IP, or an alias without an underscore. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1115).
- **Code:** `src/providers/localDockerProvider.ts` — `sshTarget`, `gatewayEndpoint`

### An agent made with Auto lands on an offline runner
- **Symptom:** an agent created with placement Auto fails to start on a runner.
- **Check:** Machines shows that runner as not answering.
- **Cause:** Auto chose among runners without looking at whether they answer.
- **Fix:** before upgrading, choose a runner by name. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1039).
- **Code:** `web/app/create.js` — `pickedHostId`

### ssh tunnels for runner agents that are gone hold ports on the main machine
- **Symptom:** `ssh … -L 127.0.0.1:<port>:127.0.0.1:<port>` processes for agents or runners that are gone (or stopped), holding local ports until Hatchabot restarts. There is no error text.
- **Check:** `ps -eo pid,args | grep -- '-L 127.0.0.1:'` on the main machine (from HB-0525 on, `ps -eo pid,args | grep -E '^ *[0-9]+ ssh .*-L /.*hb-tunnel-'`: each ssh runs under a `/bin/sh` watch whose own line names the same forward), compared with the runner agents that still run.
- **Cause:** console tunnels lived until ssh or Hatchabot ended, even after the agent stopped, was archived or deleted, or its runner was removed.
- **Fix:** before upgrading, restart Hatchabot (or end those ssh processes by PID). After upgrading they close on their own.
- **Fixed in:** `v2.191.0` (HB-1030).
- **Code:** `src/providers/localDockerProvider.ts` — `gatewayEndpoint`, `stop`, `destroy`, `dispose`; `src/api/routes.ts` — `forgetProviders`

### A runner's Check says it has no runtime image though one was installed
- **Symptom:** with HATCHABOT_IMAGE set to another repository or tag, a runner's Check says it has no runtime image (and offers Install image again) though one was installed, or calls a runner ready that has only an unrelated :latest.
- **Check:** `docker -H <runner> images`, compared with HATCHABOT_IMAGE in .env.
- **Cause:** the probe always looked for hatchabot-runtime:latest.
- **Fix:** before upgrading, trust Install image's result over the image line. After upgrading the check reads the right image.
- **Fixed in:** `v2.191.0` (HB-1108).
- **Code:** `src/orchestrator/machines/hosts.ts` — `add`; `src/api/machine/machineRoutes.ts` — `'/v1/hosts/:id/ping'`; `src/providers/resolveProvider.ts` — `pingRunner`

### After a dropped link during a download, a move or rebuild says the volume is in use
- **Symptom:** after the connection dropped during a download or an export from a runner, a later move or rebuild of that agent waits, or says its volume is in use.
- **Check:** on the runner, `docker ps --filter label=hatchabot.oneshot` shows a running `-io-` or `-ex-` container.
- **Cause:** the reader was removed only when this side closed the stream normally.
- **Fix:** before upgrading, `docker rm -f <that name>` on the runner. After upgrading it is removed by itself.
- **Fixed in:** `v2.191.0` (HB-1114).
- **Code:** `src/providers/localDockerProvider.ts` — `exportState`

### Adding a runner says a good key cannot be read
- **Symptom:** adding a runner says `the runner key <path>/agentclaw_runner cannot be read (it may have been cut short) and has no <path>/agentclaw_runner.pub beside it; remove … and add the runner again`.
- **Check:** `ssh-keygen -y -f ~/.ssh/agentclaw_runner` prints a public key (or says the file's permissions are too open).
- **Cause:** ssh-keygen was stopped by a signal (low memory), crashed, or refused a key others can read, and that was read as a damaged key.
- **Fix:** before upgrading, don't remove the key: `chmod 600` it if ssh-keygen says so, or run `ssh-keygen -y -f ~/.ssh/agentclaw_runner > ~/.ssh/agentclaw_runner.pub`, and add the runner again. After upgrading the message says which it is and to keep the key.
- **Fixed in:** `v2.191.0` (HB-0657).
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `publicHalf`

### Agents on a runner of another CPU lack memory search or messaging plugins
- **Symptom:** after Install image to a runner of another CPU, agents there lack memory search or Slack and Discord, or behave differently than here.
- **Check:** the Activity entry, or after upgrading the toast "It is not built quite as this machine's image is: …".
- **Cause:** the runner pulls the published image, and only extra packages are built onto it.
- **Fix:** build an image on the runner that matches this machine's (scripts/build-runtime-image.sh there), or use a default image that matches the published one.
- **Fixed in:** `v2.191.0` (HB-1189).
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `installRuntimeImage`; `src/orchestrator/machines/imageInstalls.ts` — `installedDiffers`; `src/orchestrator/machines/buildInputs.ts` — `inputsDiffer`; `web/app/hosts.js` — `followImageCopy`

### Agents die with "exec format error" after Install image to a runner of this machine's own CPU
- **Symptom:** after Install image, agents built on a runner whose CPU is this machine's fail to start with `exec format error`.
- **Check:** on this machine, `docker image inspect --format '{{.Architecture}}' hatchabot-runtime:latest` (or the image `HATCHABOT_IMAGE` names) differs from `docker info --format '{{.Architecture}}'` (amd64 is x86_64, arm64 is aarch64): the image was built here for another CPU, under emulation.
- **Cause:** Install image compared this machine's CPU with the runner's, not the CPU the image was built for, so it copied the image as matching.
- **Fix:** upgrade and run Install image again: a runner of the image's CPU gets the copy, any other the published image of that OpenClaw. An image that names no CPU is judged by this machine's, as before. From `v2.193.0`, an image that is not on this machine is named: `There is no image <image> on this machine, so nothing was copied: build or pull it here first.` Before upgrading, build the image for this machine's CPU (a build from Settings does), then install again.
- **Fixed in:** `v2.193.0` (HB-1188).
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `installRuntimeImage`; `src/providers/imageCopy.ts` — `imageArch`, `dockerArch`

### A runner whose ssh user or host starts with "-" or "." never opens a console
- **Symptom:** a runner added as `ssh://-name` (or `ssh://-user@host`) never connects, and one whose host starts with "." (an ssh_config alias such as `ssh://.shed`) runs agents but their consoles never open. From `v2.193.0`, adding the first is refused with `A user or host that starts with "-" cannot be reached over ssh: ssh takes it for an option and refuses it, so neither Docker nor an agent's console could reach that runner. Use the machine's own name or address.`
- **Check:** the runner's address in Settings → Hosts starts its user or host with "-" or ".", or has a port of more than five digits. `ssh -G <host>` answers `hostname contains invalid characters` for a leading "-".
- **Cause:** adding a runner took names the console tunnel refuses, so the runner was added and its consoles were never tunnelled; a leading "-" is also refused by ssh itself.
- **Fix:** for a leading "-", remove the runner and add it again by the machine's own name or address. For a leading ".", upgrade: consoles open. Before upgrading, add an ssh_config alias that starts with a letter.
- **Fixed in:** `v2.193.0` (HB-1258).
- **Code:** `src/orchestrator/machines/hosts.ts` — `addProblem`; `src/orchestrator/machines/runnerSetup.ts` — `parseSshEndpoint`; `src/providers/localDockerProvider.ts` — `sshTarget`

### Removing a runner is refused for hours while Install image copies to it
- **Symptom:** Remove on a runner says `The runtime image is being installed on this host — wait for Install image to finish (its row shows how far it has come), then remove it.`, and Install image's row has not moved for a long time; only a restart of Hatchabot ended it.
- **Check:** the runner is on another CPU than this machine (Install image pulls the published image there, `docker -H … pull --quiet …` running on this machine), or a `docker save`/`docker -H … load` is still running.
- **Cause:** a pull there has no progress to watch, and both it and the build of this machine's extra packages had 3 hours each; nothing could stop the copy, and removal waited for it.
- **Fix:** before upgrading, restart Hatchabot (`./scripts/restart.sh`) to end the copy, then remove the runner. After upgrading, Remove offers `Remove anyway? That stops the copy to "<runner>" where it is.`: the copy's docker is stopped, Install image's operation ends `Stopped: Remove anyway was chosen for <runner> while its image was being installed.`, and the runner is removed. A pull is given an hour at most, and then says `… pulling it there did not finish within an hour, so it was stopped: is that runner's link slow, or the pull stuck? Try Install image again, or pull it on that runner by hand (docker pull <image>), then Install image again.` (a pull that finishes there leaves its layers for the next one).
- **Fixed in:** `v2.193.0` (HB-1254).
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `installRuntimeImage`, `PULL_CEILING_MS`; `src/providers/imageCopy.ts` — `dockerRun`; `src/orchestrator/machines/imageInstalls.ts` — `stop`; `src/orchestrator/machines/hosts.ts` — `remove`, `IMAGE_COPY`; `src/api/machine/machineRoutes.ts` — `'/v1/hosts/:id'`; `web/app/hosts.js` — `deleteHost`

### A runner added through an ssh config alias shows as not answering for half a minute while it is up
- **Symptom:** now and then, on a busy machine, an ssh:// runner added through an alias in `~/.ssh/config` is said to be down for about 30 seconds, and its agents say "Its machine isn't answering — it may be asleep or offline", though `docker -H ssh://<alias> version` works. It comes back by itself at the next check.
- **Check:** the alias's `ssh -G <alias>` names another hostname or port, or a proxyjump, and the machine was heavily loaded, or a `Match exec` in the ssh config failed, at that moment.
- **Cause:** each reach check asks `ssh -G` where the alias goes. When that one ask failed (killed at its 5-second limit, or a failed `Match exec`), the check knocked on the alias's name as written, on port 22, which is not where the runner answers.
- **Fix:** nothing to do: it recovers by itself. Before upgrading, registering the runner as `ssh://user@<real address>:<port>` avoids it. After upgrading, a failed ask knocks where ssh last said the alias goes.
- **Fixed in:** `v2.193.0` (HB-1157).
- **Code:** `src/providers/localDockerProvider.ts` — `sshReachProbe`, `sshRoute`

### After a dropped link during an Inspect or a chat read on a runner, a move or rebuild says the volume is in use
- **Symptom:** after the connection to a runner dropped while Hatchabot was reading a stopped agent's files there (Inspect, its chats in the web app, a restore's access check), a later move, rebuild or start of that agent waits, or says its volume is in use.
- **Check:** on the runner, `docker ps --filter label=hatchabot.oneshot` shows a running container whose name has `-ro-` in it.
- **Cause:** a read-only reader whose docker client was cut off (exit 255 on a dropped link) was not removed, as downloads' and exports' readers were before `v2.191.0`; it could run on there, holding the volume.
- **Fix:** before upgrading, `docker rm -f <that name>` on the runner. After upgrading it is removed by itself when its client is cut off.
- **Fixed in:** `v2.193.0` (HB-1399).
- **Code:** `src/providers/localDockerProvider.ts` — `execShellOnVolume`, `#runOneShot`, `#reapOneShot`

### An agent stopped by a runner's drain starts again by itself after Hatchabot restarts
- **Symptom:** after Settings → Hosts → Drain stopped the agents on a runner, one of them started again by itself a little later, or at Hatchabot's next start. Its Activity shows an earlier workspace adopt, or a download, that a restart had cut off, ending "It was started again, as Start starts it.", or its timeline says "started again: a restart cut off its download".
- **Check:** the agent's Activity has an operation from before the drain that a restart cut off (an adopt, a download), and no "Its machine has been drained since, so it stays stopped." on it.
- **Cause:** a restart in the middle of an adopt or a download leaves the agent's start owed, to run at the next boot pass. An owner's Stop settles that owed start; the drain's stop did not, so the pass started what the drain had stopped.
- **Fix:** before upgrading, stop the agent again (its own Stop settles it). After upgrading, the drain settles it, and the operation says "Its machine has been drained since, so it stays stopped."
- **Fixed in:** `v2.193.0` (HB-1517).
- **Code:** `src/orchestrator/machines/hosts.ts` — `createHosts`, `drain`; `src/orchestrator/coordination/operations.ts` — `settleStartsOwedOn`

### Draining a runner lets an already-stopped agent start again after recovery
- **Symptom:** a runner is drained, but a stopped agent starts later when interrupted work resumes.
- **Check:** the agent was already stopped at drain time and still had a start owed by an adoption, interrupted download, or manager tools refresh. Busy agents explicitly named as skipped are a separate case.
- **Cause:** drain considered only running agents, leaving recovery starts owed on stopped agents (HB-1571).
- **Fix:** upgrade to the fix and drain again. Drain cancels owed starts on non-busy agents on that machine, including ones already stopped. Retry skipped agents once their work finishes.
- **Fixed in:** `v2.200.0`.
- **Code:** `src/orchestrator/machines/hosts.ts` — `drain`; `src/orchestrator/coordination/operations.ts` — `settleStartsOwedOn`; `test/machinesService.test.ts`

### An SSH console forward to a runner's previous endpoint stays open

- **Symptom:** after a runner changes endpoint, Hatchabot uses its new address but an SSH forward to its previous address remains.
- **Check:** close consoles using the old endpoint, let their requests finish and compare the remaining SSH forward's destination with the runner's current address.
- **Cause:** earlier releases cached both providers. The old provider still owned the forward.
- **Fix:** restarting an older control plane releases its forwards. With the fix, resolving the replacement removes the previous provider from the cache and its last user releases its tunnels.
- **Fixed in:** `v2.204.0` (HB-1695).
- **Code:** `src/providers/resolveProvider.ts` — `resolveProvider`; `src/orchestrator/machines/hostProviders.ts` — `createHostProviders`; `src/providers/localDockerProvider.ts` — `dispose`; `test/appShutdown.test.ts`

### A runner agent's console now and then opens something that is not the agent
- **Symptom:** opening the console of an agent on an ssh:// runner shows another program's page or error, or a connection that closes at once, though `ssh` to the runner works; opening it again a little later works.
- **Check:** on the main machine, while it happens, `ps -eo pid,args | grep -- '-L 127.0.0.1:'` has no ssh for the port the console was given, and `ss -ltnp | grep :<port>` (or `lsof -iTCP:<port> -sTCP:LISTEN` on a Mac) names another process listening there.
- **Cause:** the tunnel's local port was picked by opening and closing it, then given to ssh. Another process could take it in between: ssh's own forward then failed, but the first connection that worked, to that other process, was taken for the tunnel.
- **Fix:** before upgrading, close the console and open it again (a new tunnel picks a new port). After upgrading ssh forwards from a socket in a folder only Hatchabot's user can enter (`ps` shows `-L /…/hatchabot-tunnels-<uid>/hb-tunnel-<pid>-…/gw:127.0.0.1:<port>`, under the temp folder), and the port handed out is one Hatchabot opened itself and holds while the tunnel lives. Each ssh ends with Hatchabot's service, even one killed outright or one stopped in the moment its tunnel starts (its watch is started before ssh, and ends ssh's whole process group, also where the shell takes errexit from an exported SHELLOPTS; HB-1979), and stays the tunnel's own whatever the ssh config says: it never shares a connection (ControlMaster, ControlPath) and, with OpenSSH 8.7 or later, never goes to the background (ForkAfterAuthentication), either of which could keep a forward running after its tunnel closed. The next console opened removes the socket folders a service that ended left. This needs OpenSSH 6.7 or later on the machine Hatchabot runs on (not on the runner, whose ssh server sees an ordinary forward to a port). An older ssh client cannot forward to a socket: the console says "the ssh client on the machine Hatchabot runs on is too old to forward it (OpenSSH 6.7 or later is needed)" rather than that the runner isn't answering. `ssh -V` there gives its version.
- **Fixed in:** `v2.211.0` (HB-0525; the watch's order, and the ssh it runs, HB-1979).
- **Code:** `src/providers/localDockerProvider.ts` — `gatewayEndpoint`, `sshTunnelArgs`, `sshKnowsNoFork`, `openTunnelFront`, `tunnelFolderBase`, `reclaimTunnelFolders`, `SSH_UNDER_WATCH`; `src/providers/provider.ts` — `SshClientTooOldError`; `src/api/console/consoleRoutes.ts` — `consoleNotice`; `test/runnerConsoleTunnel.test.ts`, `test/runnerConsoleTunnelLife.test.ts`
