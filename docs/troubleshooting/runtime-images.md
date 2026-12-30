# Troubleshooting: Runtime images

Covers: the runtime images agents run on: OpenClaw versions, pins and candidates, base and derived images, and images with extra packages.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Runtime images

### A failed imported-image build leaves a permanently building or falsely ready image record
- **Check:** importing an agent requires building a derived image, and the provider throws while preparing the build, for example on a full disk. The failed attempt must clean up its new record or mark the existing record failed.
- **Cause:** import cleanup handled an explicit unsuccessful build result but not an exception thrown by the provider.
- **Fix:** apply the same image-record failure cleanup to ordinary thrown build errors while preserving deliberate crash-recovery behavior.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `buildPinned`

### Two imports build the same derived image concurrently and overwrite each other's result
- **Check:** begin importing two agents that need the same absent derived image, or start an image replacement while an import owns that image's build. Only one build should be admitted.
- **Cause:** import builds did not claim the shared BUILDING record used to coordinate image state, and image routes checked only their own in-process build set.
- **Fix:** claim the shared image row before awaiting a build and honor that claim in import and image build routes. A later request can retry after the current build settles.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `buildPinned`; `src/orchestrator/machines/runtimeImages.ts` — `buildingImages`

### A stopped agent came up running after Try on… → Pin & rebuild, or after ✕ (discard the trial) under Runtime images
- **Check:** the agent was stopped, asleep (💤) or paused by its budget before you pinned it or discarded its trial in Settings → Advanced → Runtime images, and its Setup log shows `rebuild` steps right after. The Hatchabot agent's try and end of a trial left such an agent stopped.
- **Cause:** the page rebuilt every agent it pinned or unpinned, and a rebuild ends with the agent running: answering on its chat apps and able to spend on its source. The question said "rebuild them now" for all of them.
- **Fix:** upgrade, and press Stop if it came up. Only running agents rebuild now. A stopped or sleeping one stays so, its card says "A change is waiting", and its next Start or wake moves it onto the image. The question and the result say which agents are which. On an older version, press Stop after the trial change if it came up.
- **Fixed in:** `v2.174.0`
- **Code:** `web/app/images.js` — `runTryOnAgents`, `discardTrial`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `oweRebuild`

### Trying a candidate image on agents did not save their conversation to memory first
- **Check:** after trying an image on agents (⚙ Settings → Advanced → Runtime images → 🧪, Pin & rebuild), an agent's memory lacks what was said just before; its Setup log has no `memory.checkpointed` (or `memory.checkpoint_failed`) line for that rebuild.
- **Cause:** before v2.171.0 the trial's question said Chat → Memory runs first, but its rebuild did not ask for it.
- **Fix:** upgrade. Before trying an image with an older version, use 📝 Chat → Memory on the agent's Personality tab first.
- **Fixed in:** `v2.171.0`
- **Code:** `web/app/images.js` — `runTryOnAgents`; `src/api/agents/lifecycleRoutes.ts` — `/v1/agents/:id/rebuild`

### A derived image is refused: "The last line ends with a \ that continues it into nothing", or "The heredoc <<EOF is never closed"
- **Check:** the image's Dockerfile lines (Settings → Advanced → Derived images): the last instruction ends with `\`, or a `<<WORD` heredoc has no line `WORD` after it. A derived image built before v2.160.0 from such lines runs as root: `docker inspect <its tag> --format '{{.Config.User}}'` prints `root` instead of `node`.
- **Cause:** Hatchabot appends `USER node` after your lines. A trailing `\` joins it to your last instruction, and an open heredoc takes it in as text, so the image stayed root. Saving and rebuilding such lines is now refused.
- **Fix:** finish the last instruction (drop the trailing `\`) or close the heredoc, then save and rebuild the image; agents on an old root image get `node` on their next rebuild.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `dockerfileProblem`, `buildDerivedImage`

### After a move or import, an agent pinned to a custom image is missing a tool (a compiler, a package, a messaging plugin)
- **Check:** in the agent's console, the tool is absent (`which g++`, `dpkg -l <package>`) on the destination, while `docker image inspect <its image>` on the source machine lists it in `org.hatchabot.extra-packages`, or its base image does.
- **Cause:** the image was rebuilt on the destination from its recipe, which dropped package names ending in `+` (g++), took a derived image's base as stock (its base's packages and plugins were not carried), and for packages built under a plain version tag only pulled the stock image.
- **Fix:** upgrade, then rebuild the image on the destination (remove its tag there and move or rebuild the agent again), or install the tool in a derived image. Since v2.160.0 the recipe keeps every package, lays a derived image's base packages back on, refuses a destination base without its plugins, and builds the packages onto a pulled plain base.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/machines/imageRecipe.ts` — `recipeFor`, `buildRecipeOn`

### The runtime's tool list still shows the old image after a rebuild or a promote
- **Check:** `GET /v1/runtime/capabilities` (the Runtime list of tools) disagrees with `docker run --rm --entrypoint bash <image> -c '<tool> --version'` for the same tag.
- **Cause:** the probe was cached by the tag's name for the life of the service, and a rebuilt or promoted tag names another image.
- **Fix:** restart the service, or upgrade: since v2.160.0 the cache is keyed by the image id, so a tag that moved is probed again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/machines/runtimeCaps.ts` — `probeImageCapabilities`

### Building the runtime image stops at once with "EMBED_ENGINE must be baked or none." when the install's folder has a space in its name
- **Check:** the install's path has a space (or another character a URL encodes); `node scripts/runtime-pins.mjs embed-engine 2026.9.8` prints nothing and exits 0.
- **Cause:** the pins tool decided whether it was run as a command by comparing its URL with its path, and in a URL a space is `%20`. It printed nothing, so the build had no engine rule.
- **Fix:** upgrade, or build from a path without a space. The tool now compares paths on disk.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/runtime-pins.mjs` — `isMain`; `scripts/build-runtime-image.sh`

### A runtime image built with `NODE_IMAGE`, `CHANNEL_PLUGIN_VERSION` or `BAKED_PLUGINS` set is the stock image
- **Check:** the build printed "Pulling release …'s runtime image by its digest" and "Pulled …", with no `docker build`; the image's labels do not show what was asked for.
- **Cause:** for the release's own OpenClaw, the build pulled the published image unless the embedding plugin pin or engine was changed; the other build settings were dropped without a word.
- **Fix:** upgrade and build again. Any of `NODE_IMAGE`, `CHANNEL_PLUGIN_VERSION`, `BAKED_PLUGINS`, `PLUGIN_INSTALL` or `LLAMA_CPP_PROVIDER_VERSION` now builds locally, and says so. For the OpenClaw version the release publishes, such a build gets a tag of its own (`<version>-custom-<checksum>`, as extra packages get `-plus-…`), so agents pinned to the plain version tag keep the standard image: pin an agent to the new tag to try it, or set `IMAGE_TAG` to name it yourself. For another OpenClaw version the settings are how its image is made to build, and it keeps the version tag. Before that, `BUILD_LOCAL=1` forces the local build (onto the plain tag).
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/build-runtime-image.sh`

### Building an image with extra packages replaced another image with extra packages
- **Check:** two package lists start with the same forty characters (once spaces become dashes); `docker images hatchabot-runtime` shows one `…-plus-…` tag where there should be two, and agents pinned to the first image get the second list's packages after a rebuild.
- **Cause:** the image's tag carried only the first forty characters of the list, so two such lists had the same tag, and the second build moved it.
- **Fix:** upgrade, then build the first list again and pin its agents to the new tag. A list longer than the tag shows now ends in a checksum of the whole list; short lists keep their tags.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/build-runtime-image.sh`

### Promote to an older default is accepted, then an archived agent cannot be restored
- **Check:** the archived agent follows the fleet default (no image pin) and ran OpenClaw 2026.8 or newer; the default now runs 2026.7.
- **Cause:** Promote checked only active followers for data the older image cannot read; an archived follower keeps its volume and is restored onto the default.
- **Fix:** upgrade, then promote the newer image back (or pin the archived agent to it) before restoring. Since v2.160.0 Promote names archived followers too.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/machine/imageRoutes.ts` — `/v1/runtime/images/promote`

### Runtime images: "Used by" says "nothing" but deleting the image is refused
- **Check:** `docker ps -a --filter ancestor=<tag> --format '{{.Names}}\t{{.State}}\t{{.Image}}'` lists a container, often an archived agent's stopped one. Or the image is held by an archived agent's pin, an agent's pin on a runner, another account's class, or a derived image built on it.
- **Cause:** the list and the delete checked different things. The list read only this account's classes and the pins of live agents on this machine, and no containers; the delete also counted the rest, and Docker's refusal named nobody.
- **Fix:** upgrade: "Used by" then lists everything that holds the image and how to clear it, and a refused delete says the same. Until then, clear what the Check finds: restore an archived agent and rebuild it on another image, or delete it. A container with no agent goes with `docker rm <name>`. Docker removes a tag freely when another tag shares its image, so a container only holds the image's last tag.
- **Fixed in:** `v2.172.0`
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `imageBlockers`; `src/providers/dockerImages.ts` — `imagesInUse`; `web/app/images.js` — `renderRuntimeList`

### A derived image was refused with "The heredoc <<EOF is never closed" for a line that only prints `<<EOF` in quotes
- **Check:** the refused lines have `<<` inside quotes on a line that starts an instruction, for example `RUN echo "use <<EOF to start"`.
- **Cause:** the image check read every `<<` as the start of a heredoc, quoted or not. BuildKit reads a quoted one as text.
- **Fix:** upgrade, or move the text out of the RUN line (into a file the image copies). Since the fix, a `<<` inside quotes is text. Since v2.192.0 each instruction is read joined, as docker reads it, and every line is also judged as an instruction, whatever is read as a heredoc.
- **Fixed in:** `v2.164.2`; read on the joined instruction in `v2.192.0` (HB-1032)
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `dockerfileProblem`, `shellWords`, `heredocsOn`, `joinEachLine`

### An agent moved to another machine lost a tool its image had (a package it used is "not found" there)
- **Check:** the agent is pinned to a derived image or a `-plus-…` image; after "Move to another machine" its tool calls fail with `command not found` for a package its image's labels list; the move's log says the image was rebuilt from its recipe.
- **Cause:** the recipe is read from the source machine's image list. When that read failed for a moment, the recipe took it as "no extra packages" and rebuilt the image without them.
- **Fix:** move the agent back, and then move it again once the source machine answers. Since the fix, an image list that can't be read gives no recipe ("could not be read just now … try again"), and the move offers the destination's default image instead of a thinner copy.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/machines/imageRecipe.ts` — `recipeFor`, `ensureImageOn`

### Leftover hatchabot-caps containers after reading an image timed out
- **Check:** `docker ps` shows a `hatchabot-caps-…` container (or an unnamed one running `bash -c` from an agent image) that has been up for a long time.
- **Cause:** a capability probe that timed out killed the docker client, but the container kept running; `--rm` acts only when it exits.
- **Fix:** `docker rm -f` it. Since the fix, the probe names its container and removes it when it times out.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/machines/runtimeCaps.ts` — `probeImageCapabilities`

### Hatchabot stops when a base image build starts
- **Symptom:** starting a base image build (Settings, Runtime) ends the whole service, and every console and agent page loses its connection until the service restarts. The service log shows `Unhandled 'error' event` with `EISDIR`, `ENOSPC`, `EACCES` or `EROFS` and `derived-builds/_base.log`.
- **Check:** the data folder's disk is full or read-only (`df -h` on the folder beside the database), or `derived-builds/_base.log` there is a directory or not writable.
- **Cause:** the build's log was written through a stream with no error handler, so a log that could not be opened or written was an error in the process itself, not in the build.
- **Fix:** upgrade. The build now opens its log first and fails, saying the log could not be written and why, without starting the script; a log that fails part-way stops the script first. Free space, or remove what is at `_base.log`, then start the build again.
- **Fixed in:** `v2.191.0` (HB-0878).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `buildBaseImage`

### An image built with an extra package ending in "-" lacks that tool
- **Symptom:** an image built with an extra package like `curl-` lacks that tool, and moving an agent pinned to it fails with `records a package "curl-" that is not a package name`.
- **Check:** the image's extra-packages label has a name ending in "-".
- **Cause:** apt reads a trailing "-" as "remove this package".
- **Fix:** rebuild the candidate without the "-". After upgrading it is refused up front with `"curl-" is not a package name (a "-" at the end tells apt to remove it).`
- **Fixed in:** `v2.191.0` (HB-0972).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `cleanPackages`; `src/orchestrator/machines/imageRecipe.ts` — `APT_PACKAGE_NAME`

### Creating a derived image says "Base must be a hatchabot-runtime:* tag" on a fleet with its own image repository
- **Symptom:** with HATCHABOT_IMAGE set to another repository, creating or rebuilding a derived image fails with `Base must be a hatchabot-runtime:* tag.`
- **Check:** HATCHABOT_IMAGE (in the service's environment) names a repository other than hatchabot-runtime.
- **Cause:** the base was checked against the default repository's name only.
- **Fix:** upgrade. Before, only the default repository works for derived images.
- **Fixed in:** `v2.191.0` (HB-0882).
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `baseProblem`; `src/api/machine/imageRoutes.ts` — `'/v1/images'`, `'/v1/images/:name/rebuild'`

### Every base image build says "A base image build is already running" after one hung
- **Symptom:** after a base image build hung, every new build is refused with `A base image build is already running.` until the service restarts; or a build went on after Hatchabot stopped.
- **Check:** a docker or npm process from the build is still running long after the build's time limit (`ps`).
- **Cause:** only the build script was killed; a process it started kept the build's output open, so the build never ended.
- **Fix:** kill that process by its PID, or restart the service. After upgrading the whole build stops at its limit (`The build ran past its time limit of N minutes and was stopped.`) or when Hatchabot stops (`The build was stopped as Hatchabot stopped.`).
- **Fixed in:** `v2.191.0` (HB-0883).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `buildBaseImage`, `stopAll`

### Building an older base image as the default is refused
- **Symptom:** building a base image answers `Made the default, OpenClaw 2026.7… cannot read the data of agents already on 2026.8 or newer (…). Pin those agents to their current image first, or build it as a candidate.`
- **Check:** the build was asked for as the default (candidate not ticked) for an OpenClaw older than 2026.8, and some agents run 2026.8 or newer.
- **Cause:** the default build moved every following agent onto an OpenClaw that can't read their data; only Promote checked this.
- **Fix:** do as it says. Before upgrading, tick candidate.
- **Fixed in:** `v2.191.0` (HB-1063).
- **Code:** `src/api/machine/imageRoutes.ts` — `'/v1/runtime/build'`; `src/orchestrator/machines/runtimeImages.ts` — `strandedFollowers`

### Agents pinned to a -plus- or -lite image changed after someone rebuilt it
- **Symptom:** agents pinned to a `-plus-…` or `-lite` image changed or broke after that candidate was rebuilt; after the fix the build answers `… is pinned by …; rebuilding it would change what they run.`
- **Check:** the agents' pinned image tag is the one the build wrote.
- **Cause:** the pin check named only the standard tag, not the tag an extras or engine-free build writes.
- **Fix:** unpin those agents first, or build another version.
- **Fixed in:** `v2.191.0` (HB-1074).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `baseBuildTag`; `src/api/machine/imageRoutes.ts` — `'/v1/runtime/build'`

### A derived image's build log error repeats without end
- **Symptom:** while a derived image builds, the same error toast repeats non-stop and the browser floods /v1/images/<name>/log.
- **Check:** the network tab shows back-to-back log reads.
- **Cause:** a failed read ended the follow, and the list reload started it again at once.
- **Fix:** reload the page once the server answers; after upgrading it waits up to 30 s between tries.
- **Fixed in:** `v2.191.0` (HB-0996).
- **Code:** `web/app/images.js` — `pollDerivedBuild`

### An agent's rebuild can't read its data after a default base build
- **Symptom:** after building a base image of an older OpenClaw as the default, an agent's next rebuild fails reading its data; or, after upgrading, the build ends `Built, but not made the default: OpenClaw <version> cannot read the data of agents that reached 2026.8 or newer while it built (…)` (or `Built, but not made the default: it has no memory search engine of its own and the shared service is off…`).
- **Check:** the agent runs 2026.8 or newer and follows the default, and the default's OpenClaw is older.
- **Cause:** the build checked the agents it could strand only when it started, and it could retag an image HATCHABOT_IMAGE pinned.
- **Fix:** before upgrading, promote a 2026.8 or newer image, or pin the agent to its current image. After upgrading, pin the agents it names, then promote the kept tag.
- **Fixed in:** `v2.191.0` (HB-1187).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `startBaseBuild`, `madeDefault`, `strandedFollowers`, `baseBuildRepo`; `src/api/machine/imageRoutes.ts` — `'/v1/runtime/build'`

### A default base build ends "Built, but not made the default: the OpenClaw version of … could not be read", or "… has no container while its data is still there"
- **Symptom:** a base image of an OpenClaw older than 2026.8, built as the default (from Settings or `hatchabot upgrade-image`), ends `Built, but not made the default: the OpenClaw version of <agent> could not be read, and OpenClaw <version> cannot read the data of agents already on 2026.8 or newer. It is kept as <tag>: …`, or `Built, but not made the default: <agent> has no container while its data is still there, so the OpenClaw it last ran is not known…`. Before the fix it was made the default whenever Docker gave no version for an agent's container as the build ended. If that agent was already on 2026.8 or newer, its next rebuild could not read its data.
- **Check:** `docker inspect -f '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}' <the agent's container>` fails or prints nothing; `docker volume ls` shows whether its volume is still there.
- **Cause:** a follower whose version could not be read was counted as safe for an older image. Only Promote asked for every follower's version.
- **Fix:** "could not be read": once that container answers, promote the kept tag. With `HATCHABOT_IMAGE` pinned to a version tag, build it again instead. Or pin the agent first. "No container while its data is still there": Retry the agent (restore it first if it is archived) so that its container is made again on the current default and read, or delete it, then promote. Agents with no container and no volume, agents being deleted, and agents whose first setup failed and was cleaned away do not hold the build up. Before upgrading, check each following agent's version as above before making an older image the default.
- **Fixed in:** `v2.211.0` (HB-2031).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `defaultRefusal`, `madeDefault`, `strandedFollowers`; `src/orchestrator/machines/tagPublish.ts` — `judgeFollower`, `unreadFollower`, `UnknownFollowerVersion`; `src/api/machine/imageRoutes.ts` — `'/v1/runtime/build/check'`

### A derived image build that timed out keeps running
- **Symptom:** a derived image's build says "Build timed out.", but the machine stays busy building, or the image turns up later.
- **Check:** after the time-out, a `docker-buildx` process for that build still runs (`ps -ef | grep buildx`).
- **Cause:** only the docker command itself was stopped, not what it started.
- **Fix:** before upgrading, end the leftover build by its PID. After upgrading the whole build is stopped.
- **Fixed in:** `v2.191.0` (HB-1026).
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `buildDerivedImage`

### A Rebuild after a restart races a derived build still running
- **Symptom:** after a restart during a derived image's build, the image shows "interrupted by a restart — press Rebuild", and a Rebuild fails or races, because docker is still building that tag.
- **Check:** `ps -ef | grep 'docker build'` shows a build of that tag after the restart.
- **Cause:** the build ran in its own process group, which a service stop did not reach.
- **Fix:** before upgrading, end the leftover build by its PID, then Rebuild. After upgrading a stop ends it.
- **Fixed in:** `v2.191.0` (HB-1026).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `kickImageBuild`, `derivedHalt`; `src/orchestrator/machines/derivedImage.ts` — `buildDerivedImage`

### A derived image build, a move or an import fails with "would run as root, not node"
- **Symptom:** a derived image's build or Rebuild fails with "The built image would run as root, not node: a line in it hides the USER node Hatchabot adds at the end (a heredoc that runs to the end, for example). Change the lines and Rebuild." The message shows under Settings → Advanced → Derived images, at the end of the build log, and in the owner's notice ("The derived image "<name>" FAILED to build: …"). Or a move to another machine, or an import, fails with "the image <tag> could not be built here: The built image would run as root, not node: …".
- **Check:** the build log's last line is that message in brackets. The image agents use is still tagged and runs as node (`docker image inspect --format '{{.Config.User}}' hatchabot-runtime:derived-<name>` prints `node`). After a move, the agent is still where it was; after an import, no agent was made.
- **Cause:** a line takes in the `USER node` that Hatchabot adds at the end: a heredoc whose closing word never comes (one named `<< "USER node"`, say: since BuildKit v0.22, Docker 28.2, `<<` with spaces after it opens a heredoc too), or a trailing escape. The image would run as root and break every agent on it. For a move or an import, the lines come from the agent's image recipe: the other machine's derived image, or the downloaded file.
- **Fix:** write each heredoc out, with its closing word on a line of its own and no variable in `<<`, then Rebuild; agents run on the image they had meanwhile. For a move or an import, fix the lines where they come from, Rebuild there, and move or export again, or choose the default image.
- **Fixed in:** `v2.191.0` (HB-1284, HB-1285).
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `buildDerivedImage`, `checkTag`, `useBuiltImage`, `ranAsProblem`; `src/orchestrator/machines/imageRecipe.ts` — `buildRecipeOn`

### A derived image build, a move or an import fails with "could not be checked, so it is not used"
- **Symptom:** a derived image's build fails with "The built image could not be checked, so it is not used: …. Rebuild to try again.", or with "The base <base> could not be read, so nothing was built: …". Or a move or an import fails with "the image <tag> could not be built here: The built image could not be checked, so it is not used: …".
- **Check:** `docker info` answers, and the disk is not full (`df -h /var/lib/docker`). For a move, check the same on the machine it goes to.
- **Cause:** docker could not say what user, layers or labels the built image (or its base, read just before the build) has, so it is not used.
- **Fix:** fix what the message names, then Rebuild, or try the move or the import again. Agents run on the image they had meanwhile.
- **Fixed in:** `v2.191.0` (HB-1284, HB-1285, HB-1286).
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `buildDerivedImage`, `useBuiltImage`; `src/orchestrator/machines/imageRecipe.ts` — `buildRecipeOn`; `src/providers/provider.ts` — `parseImageFacts`

### An image pin says the agent moves onto it at its next start, but it is answering
- **Symptom:** saving an image pin says "it moves onto it when it next starts", but the agent is running.
- **Check:** the agent was asleep on the dashboard, but running when the pin was saved.
- **Cause:** the page decided from its last poll, not the server's answer.
- **Fix:** before upgrading, Rebuild it by hand. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1143).
- **Code:** `web/app/operations.js` — `saveImagePin`; `web/app/panels.js` — `confirmRebuild`

### Moving or importing an agent says "no image on … is built the way …'s base is"
- **Symptom:** a move to another machine, or an import, fails with "no image on <machine> is built the way <tag>'s base is: <what differs>". The message goes on with one of three things: ". Build an image of OpenClaw <version> on this machine (ask the Hatchabot agent), then try again, or run it on <machine>'s default image" (for a runner, "… on this machine (ask the Hatchabot agent), make it this machine's default (Settings → Advanced → Runtime images) and copy it to <runner> (Settings → Hosts → Check, then Install image or Update image, offered when its image is missing or runs another OpenClaw), then try again, …"; up to `v2.211.1` it said to build it in Settings → Advanced → Runtime images, which has no button for that, and before `v2.193.0`, for a runner, "Build … on <runner> (Settings → Advanced → Runtime images)"). An import onto a runner (`hatchabot import --host`, or a restore with a `hostId`) that cannot build it there is rolled back with "the image <tag> could not be built on <runner>: no image on <runner> is built the way …" since `v2.193.0`; before, "could not be built here: no image on this machine …", with this machine's advice; a build "with <setting> set by hand to <value>, as its base was (scripts/build-runtime-image.sh)"; or "an image built there from Settings would not be either (…), so run it on <machine>'s default image" (for a runner: "an image built from Settings on this machine and installed there would not be either (…)").
- **Check:** the agent runs on a derived or `-plus-` image. What its base was built from is that base's label (`docker image inspect --format '{{index .Config.Labels "org.hatchabot.build-inputs"}}' <base>`); compare it with the same label on the other machine's runtime images. The message names the first difference.
- **Cause:** a move or import now rebuilds the image only on an image built the way its base was: the same OpenClaw, Node line, engine and messaging plugins, with the packages laid on. Before, it was built on whatever had the base's name, which could run another OpenClaw. When there is no such image, and the published image of that OpenClaw is not one, nothing is built.
- **Fix:** do what the message says: build that image (ask the Hatchabot agent for a base candidate of that OpenClaw with those packages, or run `scripts/build-runtime-image.sh` with the settings it names; an engine-free image of an OpenClaw older than 2026.8 is `hatchabot upgrade-image --version <version> --candidate --no-engine`, which the Hatchabot agent cannot ask for), then try again. The Hatchabot agent builds on this machine only, and a runner is given only this machine's default image. So for a runner: Promote it (Settings → Advanced → Runtime images), which moves every agent here with no pin onto it at its next rebuild (pin those that must stay to their current image first); then on the runner's row under Settings → Hosts press Check, then Install image (its image missing) or Update image (another OpenClaw), which makes it that runner's default too. Under a `HATCHABOT_IMAGE` pin, Promote is off and a default build moves `hatchabot-runtime:latest`, not the pin: set `HATCHABOT_IMAGE` in `.env` to the image you built and restart Hatchabot, then copy it to the runner. When the runner's image runs the same OpenClaw and differs only in how it was built (its Node line, engine, plugins or packages), its row offers no button: run the agent on that machine's default image. Or choose that machine's default image for the agent.
- **Fixed in:** `v2.191.0` (HB-0986); the advice for a runner, `v2.193.0` (HB-1515).
- **Code:** `src/orchestrator/machines/imageRecipe.ts` — `buildRecipeOn`, `recipeFor`, `standInAmong`; `src/orchestrator/machines/buildInputs.ts` — `pickStandIn`, `buildAdvice`, `settingsBuildOn`

### A move or an import says the images "changed just now" or "could not be read just now"
- **Symptom:** a move or an import fails with one of these: "<machine>'s image <base> changed just now — try again"; "this machine's images changed just now — try again"; "This machine's images could not be read just now. Try the import again."; or "<machine>'s images could not be read just now — try again".
- **Check:** something else changed the images at the same time: an image build, Install image, a promote or Make default (Settings → Advanced → Runtime images). Or docker was slow or failing (`docker info`).
- **Cause:** the image the move or import chose to build on moved (a promote moved `:latest`), or docker did not answer, between the check and the build. Nothing is built on an image other than the one that was checked.
- **Fix:** let the other image work finish, then try again. If it keeps happening with nothing else running, check docker and the disk (`df -h /var/lib/docker`).
- **Fixed in:** `v2.191.0` (HB-0986).
- **Code:** `src/orchestrator/machines/imageRecipe.ts` — `buildRecipeOn`; `src/orchestrator/transfer/transfer.ts` — `importAgentInner`, `buildPinned`

### Importing a copy on a derived image is refused for an OpenClaw older than this machine's default
- **Symptom:** importing a copy whose agent runs on a derived or `-plus-` image fails with "This copy was saved by OpenClaw <X>; this machine would run it on <Y>, which cannot read it. Update this machine's image first.", though this machine's `:latest` runs X or newer.
- **Check:** in Settings → Advanced → Runtime images, find the image the copy's image would be built on. It is one with the same layers as the copy's base, or the base that this machine's own derived image of that name is built on. That image runs OpenClaw Y.
- **Cause:** the import judges the OpenClaw of the image here that its image will actually be built on, not the image named like its base. Before, it could build the agent onto an older OpenClaw that cannot read its data.
- **Fix:** build an image of OpenClaw X the way the copy's base was, then import again. Or import it on the default image.
- **Fixed in:** `v2.191.0` (HB-0986).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `importAgentInner`; `src/orchestrator/machines/imageRecipe.ts` — `standInAmong`

### A move or archive import reports an older destination image
- **Symptom:** Hatchabot refuses the move or import and says the destination image may be too old to read the agent's data. The destination default may already be current.
- **Check:** compare the source agent's running OpenClaw release with the selected image on the destination under Settings → Advanced → Runtime images. For a pinned agent inspect its pin, or the base named for a rebuild. To read the release directly, run `docker image inspect <image> --format '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}'` on the machine that holds it.
- **Cause:** the destination needs an image compatible with the release that last wrote the agent's volume. Older Hatchabot releases could also report an incorrect version mismatch.
- **Fix:** upgrade both Hatchabot servers for a move, or upgrade the receiver for an import. Verify the selected image runs a compatible OpenClaw release. Update the pin or rebuild it on a compatible base if needed, then retry. If a missing pin is refused, retry with `--drop-pin` after verifying the destination default, or download a copy and import it there as the destination machine's owner.
- **Fixed in:** `v2.205.0` (HB-1800, stream S12).
- **Code:** `src/openclaw/compatibility.ts` — `moveCrossesDown`; `src/openclaw/releaseLabel.mjs` — `versionBehind`

### Importing a copy asks about an image that "already has the name …" here
- **Symptom:** importing a downloaded copy asks which image to use, with "a different image here already has the name <tag>" or "an image here already has the name <tag>, and nothing here says it is this one".
- **Check:** under Settings → Advanced → Derived images on this machine, one of that name has other lines or another base. Or an image of that name exists with no record of what it is (`docker images` lists it; Derived images has none of that name).
- **Cause:** nothing shows that the image here of that name is the copy's: other lines, another base or other packages, or nothing that describes it. Before, the agent was pinned to whatever image had that name, the one in this fleet's names included. This machine's own derived image of the copy's lines whose last build failed is not asked about: the import offers to build it, which rebuilds it.
- **Fix:** choose the default image, or rename or delete the image here and import again, so the copy's image is built. A copy made from this machine is pinned as before.
- **Fixed in:** `v2.191.0` (HB-1183).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `settleImage`; `src/orchestrator/machines/imageRecipe.ts` — `sameImageHere`, `recordBuilds`

### Importing a copy from a fleet with its own image repository says it "is not a runtime image name"
- **Symptom:** importing a copy exported from a machine where HATCHABOT_IMAGE names another repository (`example-runtime`, say) is refused, or asks, with `"example-runtime:derived-<name>" is not a runtime image name`.
- **Check:** the import's question, or the copy's image, names a repository other than this fleet's.
- **Cause:** the import read the copy's image names as they were and took only the default repositories.
- **Fix:** upgrade; the import then renames the images into this fleet's repository and pins the agent to the renamed name. A name with a registry host or a port is still refused. Before upgrading, import it on the default image.
- **Fixed in:** `v2.191.0` (HB-1183).
- **Code:** `src/orchestrator/machines/imageRecipe.ts` — `namedHere`, `recipeProblem`; `src/orchestrator/transfer/transfer.ts` — `settleImage`

### A derived image build fails with "is not built on …: a line in it starts another image"
- **Symptom:** a derived image's build or Rebuild, or a move or an import that builds one, fails with "The built image is not built on <base>: a line in it starts another image (a FROM hidden in a heredoc or an escape). Change the lines and Rebuild."
- **Check:** the lines have a heredoc, or a line ending in `\`, just before a `FROM`. Or a promote moved the base while the build ran (the release channel's history, Settings → Advanced → Runtime images); then a plain Rebuild works.
- **Cause:** the built image does not begin with its base's layers, as read just before the build: a `FROM` hidden in the lines, which no reading of the text sees, or a base that moved during the build.
- **Fix:** take out the hidden `FROM`, or Rebuild once the promote is done. Agents run on the image they had meanwhile.
- **Fixed in:** `v2.191.0` (HB-1286).
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `builtOnProblem`, `useBuiltImage`, `buildDerivedImage`

### A derived image is refused for setting "Hatchabot's own labels"
- **Symptom:** saving a derived image's lines says "A derived image cannot set Hatchabot's own labels (org.hatchabot.…, hatchabot.…): they say what its base was built from, and what its agents' containers are." Or its build fails with "The built image sets Hatchabot's own label <name>: a line in it hides a LABEL (in a heredoc or an escape). Change the lines and Rebuild."
- **Check:** the lines have a `LABEL` whose key starts with `org.hatchabot.`, `org.agentclaw.` or `hatchabot.`, either plainly or inside a heredoc or an escape.
- **Cause:** those labels say what an image was built from, which moves and imports match images by. And a container takes its image's labels, while Hatchabot reads its own `hatchabot.` labels on agents' containers (the console port, for one).
- **Fix:** give the label a key of your own (`org.example.…`), then save or Rebuild. A value that mentions hatchabot, or a variable in your own label, is fine.
- **Fixed in:** `v2.191.0` (HB-0986).
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `dockerfileProblem`, `labelProblem`, `useBuiltImage`

### A derived image's lines are refused as "RUN --network" for a command's --network-timeout
- **Symptom:** lines such as `RUN yarn install --network-timeout 600000` or `RUN tool --mount-point /x` are refused with "RUN --network is not allowed in a derived image." or "RUN --mount is not allowed in a derived image.".
- **Check:** the option in the line is a longer name that begins with `--network` or `--mount`, given to the command, not to `RUN`.
- **Cause:** the check matched the start of a longer option's name.
- **Fix:** upgrade. Before that, give the option another way: the tool's environment variable or config file.
- **Fixed in:** `v2.191.0` (HB-1294).
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `dockerfileProblem`

### An engine-free candidate with packages replaced the one with its engine
- **Symptom:** after building an OpenClaw 2026.7.x candidate with the same extra packages twice, once with "without memory search engine" ticked, there is only one `<version>-plus-<packages>` image, and agents pinned to it gain or lose "shared memory search only" after a rebuild.
- **Check:** `docker image inspect --format '{{index .Config.Labels "org.hatchabot.embed-engine"}}' hatchabot-runtime:<version>-plus-<packages>` shows which build holds the tag now.
- **Cause:** the packages renamed the tag first, and `-lite` was added only to a plain version tag.
- **Fix:** upgrade, then build the engine-free one again: it lands on `<version>-lite-plus-<packages>` (since v2.191.0, a list with a name holding anything but letters, digits and dots, such as `python3-pip` or `g++`, ends in the list's checksum instead, HB-1346). Re-pin the agents that should be engine-free, and rebuild the one with the engine if the old tag holds the engine-free build.
- **Fixed in:** `v2.191.0` (HB-1120).
- **Code:** `scripts/build-runtime-image.sh`; `src/orchestrator/machines/runtimeImages.ts` — `baseBuildTag`

### hatchabot image pin names hatchabot-runtime on a fleet with its own image repository
- **Symptom:** with HATCHABOT_IMAGE=<other-repo>:…, `hatchabot image pin <agent> 2026.9.8` prints "pinned to hatchabot-runtime:2026.9.8" and the rebuild cannot find the image.
- **Check:** what it printed names hatchabot-runtime while `hatchabot image tags` lists the other repository.
- **Cause:** the CLI put a bare name in hatchabot-runtime whatever the fleet's repository.
- **Fix:** before upgrading, give the full name (`<repo>:2026.9.8`). After upgrading a bare name works.
- **Fixed in:** `v2.191.0` (HB-1182).
- **Code:** `src/cli.ts` — `toTag`

### Image names end in @sha256 on a fleet whose default image is pinned by digest
- **Symptom:** with HATCHABOT_IMAGE=hatchabot-runtime@sha256:…, `hatchabot image pin <agent> 2026.9.8` pins `hatchabot-runtime@sha256:2026.9.8` and the rebuild fails; Settings → Advanced → Runtime images says "Only hatchabot-runtime@sha256:* tags are managed here."; or an import offers or pins `hatchabot-runtime@sha256:derived-<name>`.
- **Check:** HATCHABOT_IMAGE in .env contains `@sha256:`.
- **Cause:** the repository was read by cutting the name at its last `:`, which left the digest's `@sha256` in it.
- **Fix:** before upgrading, pin with the full tag (`hatchabot image pin <agent> hatchabot-runtime:2026.9.8`), or set HATCHABOT_IMAGE to a tag. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1182).
- **Code:** `src/domain/imageRepository.ts` — `imageRepository`; `src/orchestrator/machines/runtimeImages.ts` — `baseBuildRepo`, `createRuntimeImages`; `src/providers/dockerImages.ts` — `listImageTags`; `src/orchestrator/transfer/transfer.ts` — `settleImage`

### No agent can be made or rebuilt while HATCHABOT_IMAGE names an image by its digest
- **Symptom:** with HATCHABOT_IMAGE=<repository>@sha256:…, every new agent, Rebuild and Retry of an agent with no pin of its own fails with "That image name is not valid.", though the setting takes a digest as a pin.
- **Check:** HATCHABOT_IMAGE in .env contains `@sha256:`.
- **Cause:** the check of an image's name just before an agent is made on it took a name or a name and tag only.
- **Fix:** upgrade. Before that, give the same image a tag and set that: `docker tag <repository>@sha256:… <repository>:pinned`, HATCHABOT_IMAGE=<repository>:pinned, and restart the service; a tag other than `latest` is a pin too.
- **Fixed in:** `v2.212.0` (HB-2129).
- **Code:** `src/providers/dockerImages.ts` — `imageToRunOk`; `src/providers/localDockerProvider.ts` — `provision`

### hatchabot image try names an image upgrade-image never built
- **Symptom:** after `hatchabot upgrade-image --candidate`, `hatchabot image try <agent> <version>` names an image that does not exist, or the printed `docker tag hatchabot-runtime:<version> …` names the wrong image (`-lite` was built, say).
- **Check:** `docker images` shows the build under hatchabot-runtime while .env names another HATCHABOT_IMAGE.
- **Cause:** upgrade-image built with the shell's environment, not the service's .env, and printed the plain version tag.
- **Fix:** before upgrading, run it as `HATCHABOT_IMAGE=<the .env's value> hatchabot upgrade-image …`. After upgrading it reads .env.
- **Fixed in:** `v2.191.0` (HB-1182).
- **Code:** `src/cli.ts` — `'upgrade-image'`; `src/orchestrator/machines/runtimeImages.ts` — `baseBuildRepo`, `baseBuildTag`

### Setup or upgrade replaced a newer runtime image
- **Symptom:** after setup or upgrade, Settings → Advanced → Runtime images shows an older default. Agents that ran the previously promoted release may fail on their next rebuild.
- **Check:** compare the OpenClaw release on the agent's running image with the default and the previously promoted tag in Runtime images.
- **Cause:** older setup and upgrade scripts could misorder the installed and bundled OpenClaw releases.
- **Fix:** before rebuilding agents, promote the previously working runtime tag again. If that image is missing, build its release as a candidate and verify it before promoting it. Upgrade Hatchabot to a release containing this fix.
- **Fixed in:** `v2.205.0` (stream S12).
- **Code:** `scripts/setup-host.sh`, `scripts/upgrade.sh`; `src/openclaw/releaseLabel.mjs` — `versionBehind`

### After an upgrade, new agents still run an old hand-built runtime image
- **Symptom:** after upgrading, new agents still run on an old or hand-built runtime image.
- **Check:** `docker image inspect hatchabot-runtime:latest --format '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}'` prints `<no value>`.
- **Cause:** the upgrade read a missing version label as a version and kept the image.
- **Fix:** before upgrading, `./scripts/build-runtime-image.sh`; after, the next upgrade fetches this release's.
- **Fixed in:** `v2.191.0` (HB-1211).
- **Code:** `scripts/upgrade.sh` — `HAVE`

### Setup kept the default runtime image though HATCHABOT_IMAGE names another
- **Symptom:** with HATCHABOT_IMAGE set, setup said "Runtime image already present — keeping the existing :latest." and the agents then fail to start (no such image) or run an older OpenClaw.
- **Check:** `docker image inspect <HATCHABOT_IMAGE>`.
- **Cause:** setup checked and fetched only the default image.
- **Fix:** before upgrading, `HATCHABOT_IMAGE=… HATCHABOT_IMAGE_REGISTRY=… ./scripts/build-runtime-image.sh`; after, run setup again.
- **Fixed in:** `v2.191.0` (HB-1210).
- **Code:** `scripts/setup-host.sh` — `env_named`

### A base image built from the app never shows in the image list
- **Symptom:** a base image the app built (a candidate, or a build of the default) never appears in the image list, or a default build reports success but agents keep the old OpenClaw.
- **Check:** `grep HATCHABOT_IMAGE_REPO` in the service's environment or .env, then `docker images` for that repository.
- **Cause:** the build wrote to HATCHABOT_IMAGE_REPO while everything else read HATCHABOT_IMAGE's repository.
- **Fix:** before upgrading, remove HATCHABOT_IMAGE_REPO from the service's environment (it is meant for scripts run by hand) and restart. After upgrading the app's builds ignore it.
- **Fixed in:** `v2.191.0` (HB-1352).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `baseBuildEnv`, `createRuntimeImages`; `src/api/machine/imageRoutes.ts` — `'/v1/runtime/build'`

### Unnamed containers of an old runtime image cannot be pruned
- **Symptom:** `docker ps -a` lists unnamed "Created" containers of an old runtime image, and `docker image prune` cannot free that image.
- **Check:** `docker ps -a --filter status=created` shows random names with no `hatchabot.oneshot` label.
- **Cause:** model copies made their container without a name or label, so nothing swept one a failed removal left; and the cleanup could remove the container from under a copy that ran past 5 minutes, which then fell back to a download.
- **Fix:** `docker rm` them by hand. After upgrading, a left-behind one is swept.
- **Fixed in:** `v2.191.0` (HB-1027).
- **Code:** `src/providers/dockerImages.ts` — `copyFromImage`; `src/providers/localDockerProvider.ts` — `sweepOneShots`, `COPYING`

### Nothing works with a runtime image in a registry with a port
- **Symptom:** with `HATCHABOT_IMAGE` such as `registry.example:5000/runtime:latest`, every create fails and the detail says "bad image ref"; pinning an image or a class's image is refused, and the manager stays unpinned.
- **Check:** `grep HATCHABOT_IMAGE .env` shows a host with `:<port>/`.
- **Cause:** image names were read as lowercase names and slashes only.
- **Fix:** before upgrading, use a registry without a port, or retag the image locally (`docker tag … hatchabot-runtime:…`) and name that; after upgrading, nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1357).
- **Code:** `src/api/routeContext.ts` — `IMAGE_TAG_RE`; `src/providers/localDockerProvider.ts` — `IMAGE_REF_RE`; `src/orchestrator/transfer/transfer.ts` — `buildPinned`

### A derived image's lines are refused for RUN --security or --device, or a character that is not plain text
- **Symptom:** saving or rebuilding a derived image, or a move of an agent pinned to one, says "RUN --security is not allowed in a derived image." (or `--device`), or "Line <n> has a character that is not plain text. Derived image lines may hold only ordinary letters, digits, punctuation, spaces and tabs, except in a # comment line."
- **Check:** the image's lines in Settings → Advanced → Runtime images: the flag, or a character that is not plain text (an accented letter, a non-breaking space) outside a `#` comment line, or lines saved with old Mac line endings.
- **Cause:** those flags weaken the build's isolation, and a character Docker reads as a space could hide one.
- **Fix:** take the flag out, retype the line in plain text (or put the text in a `#` comment line), save the lines with ordinary line endings, and Rebuild.
- **Fixed in:** `v2.191.0` (HB-1291).
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `dockerfileProblem`, `runFlags`; `src/orchestrator/machines/imageRecipe.ts` — `buildRecipeOn`

### hatchabot upgrade-image replaced an image agents are pinned to
- **Symptom:** after `hatchabot upgrade-image --version X`, agents pinned to `…:X` run a different build after their next rebuild. After upgrading it says `<tag> is pinned by <names>; rebuilding it would change what they run. Unpin them first, or build another version.`
- **Check:** `hatchabot images` shows the tag pinned.
- **Cause:** the CLI did not ask who is pinned to the tag it builds.
- **Fix:** before upgrading, unpin them first or build another version; after upgrading the CLI refuses, as Settings does.
- **Fixed in:** `v2.191.0` (HB-1428).
- **Code:** `src/cli.ts` — the upgrade-image case; `src/api/machine/imageRoutes.ts` — `buildRefusal`

### A move takes, or refuses, the runner's image of the pin's name
- **Symptom:** after a move, a pinned agent runs another OpenClaw, or lacks packages or lines it had; or, after upgrading, a move says "has a different image of that name (the one there …)".
- **Check:** `docker -H <runner> image inspect <tag> --format '{{ index .Config.Labels "org.hatchabot.build-inputs" }}'`, compared with this machine's; for a derived image, `org.hatchabot.recipe` too.
- **Cause:** the move took the runner's image by its name.
- **Fix:** before upgrading, `docker rmi` that tag on the runner if nothing there needs it, then move; after upgrading, the same, or move it on that runner's default image. The first move of an agent on a derived image builds it there once again, which is expected.
- **Fixed in:** `v2.191.0` (HB-1325).
- **Code:** `src/orchestrator/machines/imageRecipe.ts` — `ensureImageOn`, `imageDiffers`, `sameImageHere`; `src/orchestrator/transfer/moves.ts` — `ensurePinnedImage`

### Promote is off while HATCHABOT_IMAGE pins the fleet default
- **Symptom:** Promote is refused with "Promote is off while HATCHABOT_IMAGE pins the fleet default to <pin>: …", or a candidate's notice says "Promote is off while HATCHABOT_IMAGE pins the fleet default to <pin>: to make it the default, set HATCHABOT_IMAGE in .env to its tag and restart Hatchabot."
- **Check:** HATCHABOT_IMAGE in .env names a version tag (`…:2026.9.8`) or a digest (`…@sha256:…`).
- **Cause:** that setting is a pin; Promote retags the default, so under a pin it retagged the pinned tag itself and moved every agent on it at its next rebuild.
- **Fix:** set `HATCHABOT_IMAGE=<repo>:latest` (or remove it) and restart Hatchabot, then Promote; a candidate under a pin becomes the default by setting HATCHABOT_IMAGE to its tag and restarting, not by `docker tag`. Before upgrading, don't Promote under such a pin; if you did, see what the pinned tag points at now (`docker image inspect <pin>`) and rebuild its agents deliberately.
- **Fixed in:** `v2.192.0` (HB-1256).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `promoteRefusal`, `movesFleetDefault`, `startBaseBuild`; `src/api/machine/imageRoutes.ts` — `buildRefusal`; `web/app/images.js` — `promoteImage`; `src/cli.ts` — the upgrade-image case

### Saving a derived image's lines is refused for a `USER=…` line inside a heredoc
- **Symptom:** saving or rebuilding a derived image whose lines write a script or a file with a heredoc (`RUN cat > /usr/local/bin/x.sh <<'EOF'` … `EOF`) is refused with "USER is managed for you (root during your lines, node at the end)." or "A derived image cannot contain its own FROM — the base field sets it.", although the line named is only text the script or file holds.
- **Check:** the line named is between a `RUN`, `COPY` or `ADD` line that opens a heredoc (`<<WORD`, `<<-WORD`, `<<'WORD'`) and the line `WORD` that closes it.
- **Cause:** the lines' check judged every line as an instruction, a heredoc's text too.
- **Fix:** upgrade: a `USER` line in a heredoc's text then builds. A `FROM` line is still refused, even there: where docker reads that line as an instruction instead, it would start a build on another image, and that image's own build steps would run before Hatchabot can check what was built. For a `FROM` line, and for a `USER` line before upgrading, write that line with `printf` instead of in the heredoc, e.g. `RUN printf '%s\n' 'FROM scratch' >> /etc/x.conf`, then Rebuild.
- **Fixed in:** `v2.192.0` (HB-1032), for `USER` lines.
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `dockerfileProblem`, `heredocText`, `joinInstructions`, `heredocsOn`, `useBuiltImage`

### A derived image's line is refused with "Hatchabot judges every line as if an instruction began on it"
- **Symptom:** saving, rebuilding, moving or importing a derived image is refused with a message such as "A derived image cannot contain its own FROM — the base field sets it. Hatchabot judges every line as if an instruction began on it, since its reading of heredocs and of lines that go on may not be docker's. Write line 2 another way, such as joined to the line before it, or have a RUN write that file's line with printf.", for a line that only writes text into a file or goes on from the line above.
- **Check:** line N, ignoring the spaces before it, begins with `FROM`, with a `RUN` (or `ONBUILD RUN`) that has `--mount`, `--network`, `--security` or `--device`, with a `COPY` (or `ONBUILD COPY`) that has `--from`, or an `ADD` (or `ONBUILD ADD`) of a URL (both since 2.193.0), or with a `LABEL` of `org.hatchabot.…` or `hatchabot.…`, or holds `--mount` or `--network`; and it sits in a heredoc or goes on from the line above.
- **Cause:** docker can start an instruction at the start of any line, and where it reads a heredoc or a line that goes on differently from Hatchabot, that line is an instruction (BuildKit versions differ here: 0.22, in Docker 28.2, began opening a heredoc at `<< EOF`). A `FROM` there would start a build on another image before anything could be checked, so every line is judged as an instruction.
- **Fix:** write line N another way: join it to the line before it; or have a RUN write that file's line with printf (`RUN printf '%s\n' 'from os import path' > /opt/x.py`); or, in a script, use `import os.path` rather than `from os import path`. The Runtime images page has no editor for the lines: ask the Hatchabot agent to change the image's lines, or put them in a file and run `hatchabot image derive <name> --from <file>` on the machine, which replaces them and builds the image (add `--base <tag>` to keep a base other than the fleet's default). For a move or an import, change the lines where they come from that way, and move or export again once it has built.
- **Fixed in:** `v2.192.0` (HB-1032 review): such lines are refused before anything is built.
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `dockerfileProblem`, `joinEachLine`, `runFlags`

### A derived image's lines are refused with "The heredoc … is not named with a plain word"
- **Symptom:** saving, rebuilding, moving or importing a derived image is refused with "The heredoc <<… is not named with a plain word. A heredoc's name must be a plain word such as EOF (letters, digits and _, quoted or not: <<EOF, <<'EOF').", or "The heredoc <<EOF has a line "EOF\" that ends with a \. A heredoc ends at a line that is its name alone, EOF, with nothing after it.", or "The heredoc <<… is never closed".
- **Check:** on an instruction's line (not a heredoc's text), the word that begins with `<<` or `<<-` (digits may come before it, and spaces or tabs after `<<`) holds something other than letters, digits and `_`: `<<EOF;`, `<<EOF>/x`, `<<END-OF-TEXT`, `<<'CMD\'`, `<< '#x'`, `<<=` (as in `RUN x <<= 1`). A shift with a space after it on a RUN line, such as `$((1 << 2))`, counts too: BuildKit 0.22 and later open a heredoc named `2))` there.
- **Cause:** docker names a heredoc by that whole word, with its quotes and escapes taken out, so `<<EOF;` ends only at a line `EOF;`. Hatchabot refuses any other name so that it knows where each heredoc ends, which decides the USER lines that are a heredoc's text.
- **Fix:** use a plain word with a space after it, and quote the whole name to stop `$` being expanded (`<<'EOF'`); end the heredoc with a line that is its name alone; write a shift on a RUN line as `$((1<<2))` (a heredoc's text is not read for heredocs, so a shift there needs no change). Then save, or Rebuild. For a move or an import, change the lines where they come from, Rebuild there, and move or export again.
- **Fixed in:** `v2.192.0` (HB-1032 review)
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `dockerfileProblem`, `heredocsOn`, `shellWords`; `src/orchestrator/machines/imageRecipe.ts` — `recipeProblem`, `buildRecipeOn`

### A derived image's lines are refused with "Line N ends with \\: docker reads that as an escaped \"
- **Symptom:** "Line {n} ends with \\: docker reads that as an escaped \, not as a line that goes on. End it with one \ to go on to the next line, or with none."
- **Check:** line N is outside a heredoc's text and not a comment, and it ends in two or more `\`, perhaps followed by spaces.
- **Cause:** docker carries a line into the next only when it ends in a single `\`; after `\\` the next line is an instruction of its own. Hatchabot refuses `\\` so that the lines read the same both ways.
- **Fix:** end the line with one `\` to go on to the next line, or quote a trailing `\` (`echo 'a\'`). Then save, or Rebuild.
- **Fixed in:** `v2.192.0` (HB-1032 review)
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `dockerfileProblem`, `CONTINUED`

### A derived image's lines are refused with "COPY --from is not allowed in a derived image"
- **Symptom:** saving, rebuilding, moving or importing a derived image is refused with "COPY --from is not allowed in a derived image: it copies another image's files into this one (any image on this machine, or one Docker can pull with this machine's logins). Install what you need with RUN instead, such as apt-get install or a download." An image saved before 2.193.0 with such a line no longer builds: its Rebuild is refused at once with those words, and so is a move or an import that has to build it, before anything is built (one onto a machine that already has the same image builds nothing and goes ahead); the image already built, its record and its status stay as they were.
- **Check:** the image's lines (Settings → Advanced → Runtime images) have a `COPY` (or `ONBUILD COPY`) with `--from`, perhaps after other flags, quoted (`--fr"om"=…`) or split over a line that goes on. A line in a heredoc's text that begins so counts too (the words then add "Hatchabot judges every line as if an instruction began on it").
- **Cause:** a derived image's lines start no build stage of their own, so `--from` always names another image: any image on the machine (another derived image, which a machine without it cannot rebuild, or one whose files hold keys), or one Docker pulls with the machine's registry logins. A RUN later in the same build could send those files anywhere. It is the reach of `RUN --mount=from=…`, which was refused already, and nothing in the image built shows it.
- **Fix:** change the lines to install the tool another way, with `RUN apt-get install -y …`, or by downloading its release in a RUN (`RUN curl -fsSL <url> -o /usr/local/bin/<tool> && chmod +x /usr/local/bin/<tool>`). The Runtime images page has no editor for the lines: ask the Hatchabot agent to change the image's lines, or put them in a file and run `hatchabot image derive <name> --from <file>` on the machine, which replaces them and builds the image (add `--base <tag>` to keep a base other than the fleet's default). For a move or an import, change the lines where they come from that way, and move or export again once it has built. Before upgrading such lines still build.
- **Fixed in:** `v2.193.0` (HB-1473, HB-1470): such lines are refused before anything is built.
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `dockerfileProblem`, `copyFlags`, `derivedBuildProblem`; `src/api/machine/imageRoutes.ts` — `'/v1/images/:name/rebuild'`; `src/orchestrator/machines/imageRecipe.ts` — `recipeProblem`, `buildRecipeOn`

### A derived image's lines are refused with "ADD of a URL is not allowed in a derived image"
- **Symptom:** saving, rebuilding, moving or importing a derived image is refused with "ADD of a URL is not allowed in a derived image: Docker fetches it from this machine's own network, where it can reach services only this machine can (a git address, or a source named by a variable such as $X, counts as one). Download it with RUN curl instead, which runs in the build's own network." An image saved before 2.193.0 with such a line no longer builds: its Rebuild is refused at once with those words, and so is a move or an import that has to build it, before anything is built (one onto a machine that already has the same image builds nothing and goes ahead); the image already built, its record and its status stay as they were.
- **Check:** the image's lines (Settings → Advanced → Runtime images) have an `ADD` (or `ONBUILD ADD`) whose source, after its flags, is a URL (`http://…`, `https://…`, any `scheme://…`) or a git address (`git@host:team/repo.git`, `https://…/repo.git#ref`, `github.com/…`), or holds a `:`, a `$` (a variable such as `$X` or `${X}`) or a `\`. A line in a heredoc's text that begins so counts too (the words then add "Hatchabot judges every line as if an instruction began on it").
- **Cause:** Docker's daemon fetches an ADD's URL or git address itself, from the machine's own network rather than the build's: it reaches services bound to the machine's loopback, which a build's RUN cannot, and it follows redirects, so a public address can lead there. Lines from an imported image, or lines confirmed without reading them, could read such a service and send what it answers anywhere. A source named by a variable is refused too, since an ARG or ENV can hold a URL.
- **Fix:** change the lines to download it in a RUN, which runs in the build's own network: `RUN curl -fsSL <url> -o /opt/<file>`, unpacking an archive in the same RUN (`&& tar -xzf /opt/<file> -C /opt`); for a git repository, `RUN git clone --depth 1 <url> /opt/<repo>`. An ADD that stays (of a heredoc, or of a file in the build folder) names its source in full, not through a variable. The Runtime images page has no editor for the lines: ask the Hatchabot agent to change the image's lines, or put them in a file and run `hatchabot image derive <name> --from <file>` on the machine, which replaces them and builds the image (add `--base <tag>` to keep a base other than the fleet's default). For a move or an import, change the lines where they come from that way, and move or export again once it has built. Before upgrading such lines still build.
- **Fixed in:** `v2.193.0` (HB-1500): such lines are refused before anything is built.
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `dockerfileProblem`, `addSources`, `fetchedSource`, `derivedBuildProblem`; `src/api/machine/imageRoutes.ts` — `'/v1/images/:name/rebuild'`; `src/orchestrator/machines/imageRecipe.ts` — `recipeProblem`, `buildRecipeOn`

### A default base image build cut off by a restart leaves the new OpenClaw a candidate
- **Symptom:** after Hatchabot restarted (an upgrade, a reboot, a crash) during a default base image build the app ran (`POST /v1/runtime/build` without `candidate`), or just as it ended, the new OpenClaw is not the fleet default and nobody was told: the build log ends "(candidate — :latest untouched)". From `v2.193.0`, This machine's Activity list has a failed "Base image build" row, and it and the Hatchabot agent (asked about the last base build) say "The default base image build for OpenClaw <version> was cut off by a restart, so it was not made the fleet default. If it got to its end, it is kept as hatchabot-runtime:<version> (Settings → Advanced → Runtime images): try it on an agent, then promote it. If it is not there, build it again." Under a `HATCHABOT_IMAGE` pin to another tag it says "hatchabot-runtime:latest was not moved to it" and "then build it again to move hatchabot-runtime:latest": the runtime repository's `:latest`, which a default build moves then, not the pin. When docker says the default's tag already names the candidate (the restart came just after the tag moved), the row succeeds instead, with "The default base image build for OpenClaw <version> was cut off by a restart, but hatchabot-runtime:latest names hatchabot-runtime:<version> now, so it is the fleet default." If docker does not answer within a minute of the start, the build is said to be cut off.
- **Check:** `docker image ls hatchabot-runtime` lists the version's tag, and `:latest` (or the pin) is a different image id. The service's log shows it started again after the build began.
- **Cause:** a default build runs as a candidate and takes the default's tag only as it ends. A restart during the build, or between its end and the tag, left the candidate and no record of the build.
- **Fix:** if the candidate is listed, start an agent on it, then Promote it (under a pin, build it again as the default). If it is not listed, build it again. After upgrading, a cut-off build is said at the next start.
- **Fixed in:** `v2.193.0` (HB-1255).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `createRuntimeImages`, `startBaseBuild`, `cutOffWords`, `movedBeforeCutOff`, `madeDefault`; `src/orchestrator/coordination/operations.ts` — `beginOperation`

### An interrupted base image build has no result after a database write failure

- **Symptom:** The service restarted during a base image build. The build remains interrupted after the machine can write its database again.
- **Check:** Look for the interrupted Base image build in this machine’s Activity and a database write error around the service restart. Compare the candidate and default image IDs in Runtime images.
- **Cause:** When SQLite refused the image service’s claim on the interrupted build, later operation recovery skipped the tag comparison.
- **Fix:** Restore database writes and upgrade. Startup or the ten-minute retry pass asks the image service to compare the tags and record how the build ended. The same pass retries a refused result write without restarting Hatchabot. If a newer build is running, further build requests wait for it to finish.
- **Fixed in:** `v2.205.0` (HB-1665).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `resumeBaseBuild`. `src/orchestrator/lifecycle/operationsResume.ts` — `retryHeldOperations`.

### A base image build stays "already running" after it has ended
- **Symptom:** a new base image build in the app (`POST /v1/runtime/build`, or the Hatchabot agent's candidate build) refuses with "A base image build is already running." long after the build's script has exited (no `build-runtime-image.sh` in `ps`), and the log has stopped growing. Only a restart ended it.
- **Check:** `ps -ef | grep build-runtime-image` shows nothing; the disk that holds Hatchabot's data hangs or is very slow (`df -h` and `dmesg` show I/O errors or a stuck network mount).
- **Cause:** an ended build waited without a limit for its log's last writes, and a failed one for the read of its log's end, which it is judged by; on a disk that hangs neither finished.
- **Fix:** fix the disk, then restart Hatchabot. After upgrading, an ended build waits 10 seconds at most for its log's last writes, and a failed one 10 seconds more for the read of its log's end; then its outcome is its exit code alone ("The build stopped with code N; see its log." for a failure).
- **Fixed in:** `v2.193.0` (HB-1290).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `BASE_LOG_GRACE_MS`, `createRuntimeImages`; `src/orchestrator/machines/buildFailure.ts` — `buildFailureReason`

### A derived image that built is marked "interrupted by a restart — press Rebuild"
- **Symptom:** a derived image's build finished (its log ends with the image taking its tag) and Hatchabot was stopped or upgraded within the next few seconds; after the start Settings → Advanced → Derived images shows the image FAILED with "interrupted by a restart — press Rebuild".
- **Check:** `docker image inspect hatchabot-runtime:derived-<name>` shows an image made at the build's end, and the build log has no error at its end.
- **Cause:** the image was marked READY only once its log had closed, up to 10 seconds after the build; a stop in between left it BUILDING, and the next start marks every BUILDING image failed.
- **Fix:** press Rebuild (it builds the same image again, mostly from docker's cache). After upgrading, an image is READY as soon as it takes its tag.
- **Fixed in:** `v2.193.0` (HB-1292).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `kickImageBuild`; `src/orchestrator/machines/derivedImage.ts` — `buildDerivedImage`

### Hatchabot restarts as a derived image's build ends on a full disk
- **Symptom:** a derived image's build fills the disk. As it ends, Hatchabot restarts (every console and chat drops for a moment), and the image then says "interrupted by a restart — press Rebuild", though its build had ended.
- **Check:** `df -h` shows the disk with Hatchabot's data full, and the service log ends with `database or disk is full` just after the build.
- **Cause:** how the build ended could not be written to the database. Nothing handled that error, and Node ends the process on one.
- **Fix:** free some space (`docker builder prune`, old backup sets), then press Rebuild if the image asks for it. After upgrading Hatchabot goes on: its log says "a derived image build ended and its record could not be written; trying again until it is", and the image shows as building until there is room, then, within a minute, how its build ended.
- **Fixed in:** `v2.212.0` (HB-0374).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `kickImageBuild`; `src/util/backoffWait.ts` — `waitWithBackoff`

### A long build's log shows only its first lines for a moment
- **Symptom:** while a long base or derived image build runs, its log under Settings → Advanced (or `GET /v1/runtime/build`) shows only its first lines, a part of the "bytes of output left out here" note, or nothing, for one refresh, then its end again.
- **Check:** the build's output is past 4 MiB (the log is cut back to its first and last lines from there).
- **Cause:** the log was cut to its first lines before its new end was written, so a read between the two found the first lines alone; and a read that took the log's size just before a cut read past its new end, and found nothing.
- **Fix:** nothing is lost: the next refresh shows the end. After upgrading, the new end is written before the old one is cut, and a read that comes back short takes the log's end again.
- **Fixed in:** `v2.193.0` (HB-1293).
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `openBuildLog`, `writeAll`, `readLogTail`

### Two moves or imports at once that build the same image fail or use each other's image
- **Symptom:** two agents on the same `-plus-` image (a base with packages) are moved to the same machine, or imported, at the same time, and one fails with "the image <tag> could not be built here: The built image could not be checked, so it is not used: …" or with "… is not built on its base", while the other works; or both work, but one was checked against the other's build.
- **Check:** the two moves or imports started within the time one build takes, and both name the same image tag.
- **Cause:** every build of a tag builds to its one check name (`<repo>-check:<tag>`) in that machine's docker, and a plain tag has no record that one build claims first, so two builds of it on one machine at once shared that name.
- **Fix:** move or import the one that failed again. After upgrading, the second build of a tag on a machine waits for the first; builds of it on two machines still go side by side.
- **Fixed in:** `v2.193.0` (HB-1322).
- **Code:** `src/orchestrator/machines/imageRecipe.ts` — `buildRecipeOn`, `recipeBuilds`, `recipeMachines`

### A base image build fails with "would run as 'root', not node" or "carries no build-inputs label"
- **Symptom:** a base image build (the app's, the Hatchabot agent's candidate build, or `scripts/build-runtime-image.sh`) fails with "hatchabot-runtime:<tag> would run as '<user>', not node: docker/Dockerfile.runtime must end with USER node. Removing it." or "hatchabot-runtime:<tag> carries no build-inputs label (org.hatchabot.build-inputs), so no machine could tell what it was built from: docker/Dockerfile.runtime must set it. Removing it.", maybe followed by "hatchabot-runtime:<tag> names the image it named before this build again." Or, for the release's published image it pulled instead of building: "✗ The published image <image>@sha256:… would run as '<user>', not node, which the agents' volumes and Claude Code need. Not using it." or "✗ The published image <image>@sha256:… carries no build-inputs label (org.hatchabot.build-inputs), so no machine could tell what it was built from. Not using it."
- **Check:** for a pulled image, `docker image inspect --format '{{.Config.User}} {{ index .Config.Labels "org.hatchabot.build-inputs" }}' <the image the message names>` prints a user other than `node`, or no `v1;openclaw=…` label. Otherwise `git status docker/Dockerfile.runtime` (or `git diff`) in the install shows it edited: its last `USER` line is not `USER node`, or its `LABEL org.hatchabot.build-inputs=` line is gone or changed.
- **Cause:** the Dockerfile was edited by hand. An image that runs as root breaks every agent on it, and one without its build-inputs label cannot be told from the standard image of its OpenClaw on another machine. From `v2.193.0` a locally built base image is checked for both, as derived images and recipes are, before it keeps its tag, and so is the published image a release's manifest names before it is tagged here. A release builds that image from the same Dockerfile, which sets both, so a published image that fails is not one a Hatchabot release built.
- **Fix:** put back `docker/Dockerfile.runtime` (`git checkout docker/Dockerfile.runtime`), and add packages through the build's extra packages or a derived image instead, then build again. For a pulled image, build from source instead (`BUILD_LOCAL=1 ./scripts/build-runtime-image.sh`), and report it (Report a problem): nothing is tagged from it.
- **Fixed in:** `v2.193.0` (HB-1326; the pulled image, HB-1511).
- **Code:** `scripts/build-runtime-image.sh` — `not_used`, `use_pulled`

### A base image built from Settings with no version leaves its agents without memory search
- **Symptom:** a build of the runtime image from Settings (or `POST /v1/runtime/build`) with no OpenClaw version chosen started while the shared memory search service was off, and agents rebuilt on the new image have no memory search. From `v2.193.0` such a build is refused with `OpenClaw <version> has no memory search engine of its own to bake, so its agents need the shared memory search service: start it first (Settings → Hosts).`
- **Check:** `docker image inspect --format '{{index .Config.Labels "org.hatchabot.embed-engine"}}' hatchabot-runtime:latest` says `none`, and Settings → Hosts shows the shared memory search service off.
- **Cause:** with no version given, the build uses the Dockerfile's OpenClaw (2026.8 or later, which has no engine to bake), but whether it needs the shared service was judged as for an OpenClaw that bakes one.
- **Fix:** start the shared memory search service (Settings → Hosts), then rebuild the agents. After upgrading, the build is refused until the service is on.
- **Fixed in:** `v2.193.0` (HB-1185).
- **Code:** `src/api/machine/imageRoutes.ts` — `registerImageRoutes`; `src/openclaw/compatibility.ts` — `needsSharedEmbedder`

### Importing a copy of this machine's own derived image asks about "a different image" after its base was deleted
- **Symptom:** importing a copy exported from this machine asks which image to use, with `a different image here already has the name hatchabot-runtime:derived-<name>`, and offers only the default image, though the derived image here is the one the copy was made with.
- **Check:** Settings → Advanced → Derived images shows the one of that name with the copy's lines, and its base (the image it was built on) is no longer in `docker images`.
- **Cause:** a derived image here was judged by whether its record builds the same on its base, which cannot be judged once that base is deleted.
- **Fix:** upgrade and import again: with its base gone, the image itself is judged and taken as the copy's when its lines, its packages and the stamp of what it was built from are the copy's, and the build inputs it took from its base are the ones the copy names. Anything else is still asked about, and so is a copy from before the build-inputs label, which names none. Before upgrading, rebuild the derived image on a base that is here (Change base), then import.
- **Fixed in:** `v2.193.0` (HB-1331).
- **Code:** `src/orchestrator/machines/imageRecipe.ts` — `sameImageHere`, `builtAsRecord`; `src/orchestrator/transfer/transfer.ts` — `settleImage`

### A base image build that failed says nothing on Runtime images
- **Symptom:** a base image build (asked of the Hatchabot agent) ends, and Settings → Advanced → Runtime images shows no new image and no reason; a build cut off by a restart says nothing there either.
- **Check:** `GET /v1/runtime/build` (or the Activity list) has `ok: false` and an `error` for the last build.
- **Cause:** the tab showed a base build only while it ran; how it ended reached the owner only through Activity and the Hatchabot agent.
- **Fix:** upgrade: the tab says how the last base build ended (✓ finished, or ⚠ with its reason) until another starts or Hatchabot restarts; after a restart it says only a build the restart cut off, in the restart's words. Before upgrading, and for a build before the last restart, read the reason in Activity, or ask the Hatchabot agent.
- **Fixed in:** `v2.193.0` (HB-1510).
- **Code:** `web/app/images.js` — `pollBaseBuild`, `baseBuildLine`

### Runtime images still says "Building an image…" after the build ended
- **Symptom:** Settings → Advanced → Runtime images stays at "Building an image for OpenClaw …" long after the build finished or failed.
- **Check:** close Settings and open the tab again: the line then says how the build ended.
- **Cause:** the page asks every 3 seconds while a build runs, and stopped asking at the first answer that failed (Hatchabot restarting, the network gone for a moment).
- **Fix:** open the tab again. After upgrading, the page asks again until it has an answer.
- **Fixed in:** `v2.212.0` (HB-1624).
- **Code:** `web/app/images.js` — `pollBaseBuild`

### `hatchabot upgrade-image` or the build script says "promoted to :latest", but the fleet stays on the old image
- **Symptom:** with HATCHABOT_IMAGE set to a version tag or a digest, the build run by `hatchabot upgrade-image` (not `--candidate`) or by `scripts/build-runtime-image.sh` by hand ends `Built hatchabot-runtime:<version> (promoted to :latest)` (or `Pulled …`), yet the fleet default did not change and only agents pinned to `hatchabot-runtime:latest` show "update available". After upgrading it ends `Built hatchabot-runtime:<version> (moved hatchabot-runtime:latest; the fleet default stays <pin>)` and `To make it the fleet default, set HATCHABOT_IMAGE in .env to hatchabot-runtime:<version> and restart Hatchabot.` (A default build the app runs, `POST /v1/runtime/build` without `candidate`, runs the script as a candidate, so its log said "(candidate — :latest untouched)" instead, and its notice named the pin; that notice now ends with the same step.)
- **Check:** the `HATCHABOT_IMAGE=` line in Hatchabot's .env names a tag other than `:latest`, or `@sha256:…`.
- **Cause:** the build script said "promoted" whenever it moved `<repo>:latest`; under such a pin the fleet default is the pinned image, which the build leaves alone (and Promote is off), and nothing said how to move the fleet onto the build.
- **Fix:** before or after upgrading, set `HATCHABOT_IMAGE` in .env to the built tag (or to `<repo>:latest`) and restart Hatchabot, then rebuild the agents that should adopt it (memory kept). After upgrading the build says so itself.
- **Fixed in:** `v2.193.0` (HB-1355).
- **Code:** `scripts/build-runtime-image.sh` — `moved_latest`; `src/cli.ts` — the upgrade-image case; `src/orchestrator/machines/runtimeImages.ts` — `startBaseBuild`

### A base image build's log ends "(candidate — :latest untouched)" for a build that became the default
- **Symptom:** after a default base image build the app ran (`POST /v1/runtime/build` without `candidate`), its log ends `Built hatchabot-runtime:<version> (candidate — :latest untouched)` (or `Pulled …`), though the notice says it is now the default. After upgrading a line follows it: `Then Hatchabot made it the fleet default: hatchabot-runtime:latest names hatchabot-runtime:<version> now.`, under a pinned HATCHABOT_IMAGE `Then Hatchabot moved hatchabot-runtime:latest to it: … The fleet default stays <pin>, as HATCHABOT_IMAGE pins it.`, or `Then Hatchabot did not make it the fleet default: <why>`.
- **Check:** `docker image inspect --format '{{.Id}}' hatchabot-runtime:latest` and the same for `hatchabot-runtime:<version>` give the same id: the build was made the default.
- **Cause:** the app builds a default image as a candidate, so the script leaves :latest alone, and makes it the default itself once the build has ended and its checks still hold; the log held only the script's words.
- **Fix:** nothing in the image: go by the notice, or compare the ids above. After upgrading the log says what was done.
- **Fixed in:** `v2.193.0` (HB-1508).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `startBaseBuild`, `madeDefault`; `src/orchestrator/machines/derivedImage.ts` — `appendBuildLogLine`

### hatchabot upgrade-image or the upgrade built the runtime image, but the app does not see it
- **Symptom:** `hatchabot upgrade-image` ends `Built …` (or the upgrade says its image is fetched), yet Settings → Advanced → Runtime images and `hatchabot images` do not show the new image, and agents rebuilt on it fail or stay on the old one.
- **Check:** in the shell you ran it from, `env | grep '^DOCKER_'` lists DOCKER_CONTEXT, DOCKER_HOST (with no DOCKER_HOST line in Hatchabot's .env), DOCKER_TLS_VERIFY, DOCKER_CERT_PATH or DOCKER_CONFIG, or `docker context show` names a context other than `default`.
- **Cause:** the build ran on the Docker daemon this shell points at, not the one the service uses (the one .env names, or the default). doctor already asked the service's daemon.
- **Fix:** before upgrading, run it with the shell's settings unset: `env -u DOCKER_CONTEXT -u DOCKER_HOST -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH -u DOCKER_CONFIG hatchabot upgrade-image` (keep DOCKER_HOST when .env names it). After upgrading, both drop the shell's daemon settings and use the .env's. The upgrade keeps the shell's only when it cannot read .env, and says so. A DOCKER_HOST set only in systemd's environment (`~/.config/environment.d/`), not in .env, is the service's but is still not the one the image step uses, before or after upgrading: put the same `DOCKER_HOST=` line in .env, then `./scripts/restart.sh`. A docker CLI current context other than the service's (Docker Desktop opened on Linux) is not followed either, from HB-1728 for `hatchabot upgrade-image` and HB-1732 for the upgrade's image step: both take the context the service's start wrote down (`<database>.docker-context`), unless .env names DOCKER_HOST or DOCKER_CONTEXT.
- **Fixed in:** `v2.193.0` (HB-1354); the current context, HB-1728 and HB-1732, in `v2.204.0`.
- **Code:** `src/cli.ts` — the upgrade-image case; `scripts/upgrade.sh` — `DAEMON_SETTINGS`

### An image built by hand with HATCHABOT_IMAGE_REPO set is not in the image list
- **Symptom:** `hatchabot upgrade-image` (or the upgrade's image step) ran with HATCHABOT_IMAGE_REPO set in your shell. The image was built or fetched, but Settings → Advanced → Runtime images and the fleet default do not show it.
- **Check:** `echo "$HATCHABOT_IMAGE_REPO"` in that shell names a repository other than the one HATCHABOT_IMAGE in .env names (`hatchabot-runtime` by default), and `docker images "$HATCHABOT_IMAGE_REPO"` lists the build.
- **Cause:** HATCHABOT_IMAGE_REPO is a by-hand override, kept on purpose. A build made with it goes into that repository, where the app and its image list do not look, and nothing said so.
- **Fix:** before or after upgrading, build again without it (`unset HATCHABOT_IMAGE_REPO`), or tag the build into the fleet's repository: `docker tag <that repository>:<tag> <the fleet's repository>:<tag>`. After upgrading, both warn before the build and give that command, and it is the one way the run says to use the image.
- **Fixed in:** `v2.193.0` (HB-1386).
- **Code:** `src/cli.ts` — the upgrade-image case; `scripts/upgrade.sh` — `HATCHABOT_IMAGE_REPO`

### A moved or imported agent's image is built on a hand-made image that runs otherwise, or is refused as running otherwise
- **Symptom:** an agent moved to a runner, or imported, runs as root, or with another entrypoint, environment, volume or working folder than on its old machine; one of the two machines has an image built by hand in the runtime repository, `FROM` one of Hatchabot's with only a `USER`, `ENV`, `ENTRYPOINT`, `CMD`, `VOLUME`, `WORKDIR` or `ONBUILD`. After upgrading, the move or import is refused instead: `no image on <machine> runs as <tag> does: <image> there is built the same way and runs otherwise (its user, entrypoint, command, environment, volumes, working folder or the rest of how it runs), so one of them was built by hand: if it is <image>, build … on <machine> (Settings → Advanced → Runtime images) or take <image> out of the runtime repository; if it is <tag>, make it a derived image where it was made, so its lines travel; or run it on that machine's default image` (`here` for an import; for a derived image, `runs as <tag>'s base <base> does: … Build that base the same way on <machine>, or run it on that machine's default image`; for a base taken by its name, from before `v2.191.0`, `<base> there runs otherwise`).
- **Check:** run `docker image inspect --format '{{json .Config.User}} {{json .Config.Entrypoint}} {{json .Config.Cmd}} {{json .Config.Env}} {{json .Config.Volumes}} {{json .Config.WorkingDir}} {{json .Config.OnBuild}} {{json .Config.Shell}} {{json .Config.StopSignal}}'` for `<image>` on that machine and for the agent's image (a derived image's base) on the old one: they differ in something. `NODE_VERSION` and `YARN_VERSION` in the environment are not compared: ignore them. Both have the same layers (`{{json .RootFS.Layers}}`) or the same `org.hatchabot.build-inputs` label, which is why one stood in for the other.
- **Cause:** an image stood in for a recipe's base by its layers or by its build-inputs label alone, and an image built `FROM` the base that adds no files has both.
- **Fix:** after upgrading, a stand-in must also run as the base does, and a base taken by its name must run as the agent's did. The refusal names the fix for each side, as it cannot tell which was built by hand. When the machine's image is the hand-made one: build that OpenClaw there from Settings → Advanced → Runtime images (or Install image; with settings set by hand, `scripts/build-runtime-image.sh` with them), or take the hand-made image out of the runtime repository (`docker tag` it into another repository, then `docker rmi` its name there), then move or import again. When the agent's image (or a derived image's base) is the hand-made one: build one the same way on that machine, make it a derived image on the machine it came from so its lines travel, or run the agent on that machine's default image. A file exported before `v2.193.0`, or from an older Hatchabot, does not say how its base runs and is matched as before.
- **Fixed in:** `v2.193.0` (HB-1330).
- **Code:** `src/orchestrator/machines/buildInputs.ts` — `standsFor`, `pickStandIn`; `src/orchestrator/machines/imageRecipe.ts` — `recipeFor`, `wanted`, `runsOtherwise`; `src/providers/provider.ts` — `runConfigId`, `configIdKnown`; `src/providers/dockerImages.ts` — `listImageTags`

### A member's import asks about the image of another household's default
- **Symptom:** someone who is not the machine's owner imports an agent exported from another household's Hatchabot, and is asked about its image (`only this machine's owner can pin an agent to a particular image`, or that only the owner can build it) instead of the import running on this machine's default image.
- **Check:** the file's image is the other household's `<repository>:latest` (its default); here it is renamed into this fleet's repository, and this machine's default is pinned to another tag (`HATCHABOT_IMAGE` in `.env`).
- **Cause:** the renamed `:latest` was taken as a particular image to pin, not as the other fleet's default.
- **Fix:** choose to run it on the default image. After upgrading, a member's import of another fleet's `:latest` runs on this machine's default, unpinned, with no question; the owner is still asked.
- **Fixed in:** `v2.193.0` (HB-1332).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `settleImage`

### `hatchabot image derive` says "Base must be a hatchabot-runtime:* tag."
- **Symptom:** `hatchabot image derive <name> …` with no `--base` fails with `error: Base must be a hatchabot-runtime:* tag.`
- **Check:** `HATCHABOT_IMAGE` in `.env` pins the fleet's image by digest (`<repository>@sha256:…`).
- **Cause:** the fleet's default was given as the base, and a derived image is built only on a tag (recipes, moves and Change base look a base up by its tag).
- **Fix:** give the base: `--base <repository>:<version>`. After upgrading, it is built on a tag here of that same image and says which (`The fleet's image is pinned by digest: built on <tag>, its tag on this machine.`); with none, it says `The fleet's image is pinned by digest: give --base <repository>:<version>.`
- **Fixed in:** `v2.193.0` (HB-1353).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `derivedBase`; `src/api/machine/imageRoutes.ts` — `'/v1/images'`

### `hatchabot upgrade-image` refuses to build: the service is older than the CLI, or did not make it the default
- **Symptom:** `hatchabot upgrade-image` reports that the service is older than the CLI, cannot confirm the build, or has kept the built image as a candidate. The last message names the candidate tag.
- **Check:** on Linux, use `systemctl --user status hatchabot` to check when the service restarted. Read the CLI's reason and the service log. Open Settings → Advanced → Runtime images to verify the candidate and default tags. Check Settings → Hosts for shared memory search.
- **Cause:** the CLI and running service may be on different releases. The selected image may need shared memory search or may be too old for one of the agents named in the refusal.
- **Fix:** finish the upgrade and restart the service with `./scripts/restart.sh` from the install folder. Retry once the service answers. For a retained candidate, turn on shared memory search or pin the affected agents to their current compatible image as the message directs. Then use Promote under Settings → Advanced → Runtime images. If the fleet default is pinned, rerun `hatchabot upgrade-image --version <version>`.
- **Fixed in:** `v2.193.0` (HB-1450).
- **Code:** `src/cli.ts` — the `upgrade-image` case; `src/api/machine/imageRoutes.ts` — `'/v1/runtime/build/check'`; `src/orchestrator/machines/runtimeImages.ts` — `defaultRefusal`, `madeDefault`

### Setup says the runtime image .env pins is not on this machine
- **Symptom:** setup says `⚠ The runtime image .env pins, <repository>:<version> (HATCHABOT_IMAGE), is not on this machine, and setup does not fetch a pinned image: agents cannot start until it is here …`, and agents then fail to start.
- **Check:** `docker image inspect <repository>:<version>` says no such image, and `HATCHABOT_IMAGE` in `.env` names it.
- **Cause:** setup fetched only the release's default image, never a pin.
- **Fix:** `OPENCLAW_VERSION=<version> NO_LATEST=1 ./scripts/build-runtime-image.sh` (it downloads the published image, or builds it), or take `HATCHABOT_IMAGE` out of `.env` for this release's default. After upgrading, setup does that itself when the pin is an OpenClaw version's own image in the fleet's repository, and says the command again when it could not; any other pin (a digest, a hand-made name) is still only named, with `docker pull <image>`.
- **Fixed in:** `v2.193.0` (HB-1376).
- **Code:** `scripts/setup-host.sh`

### An imported derived image installs packages its lines do not name
- **Symptom:** a derived image that came with an import (or a move) installs packages, such as `jq`, that none of its Dockerfile lines install; every Rebuild installs them too. Since v2.193.0 its row in the derived images list says "+ base packages: jq, …" under its lines.
- **Check:** Settings → Advanced → Derived images shows "+ base packages:" on the image's row; its lines (🔎) do not name them.
- **Cause:** an import lays on the base here, before the image's own lines, the packages the image's base had on the machine it came from and this machine's base does not, so it builds what it was built on there. They are kept apart from the lines, and every build lays them on.
- **Fix:** nothing to do: they are what the image had where it came from. They cannot be taken out from the app yet; to build without them, make a new derived image from the same lines under a new name (ask the Hatchabot agent, or `hatchabot image derive <new name> --from <file>`) and pin the agents to it: one derived under the image's own name keeps its base packages.
- **Fixed in:** `v2.193.0` (named; not editable)
- **Code:** `src/store/store.ts` — `finishDerivedBuild`; `src/api/machine/imageRoutes.ts`; `web/app/images.js` — `loadDerivedImages`

### A derived image build that was stopped leaves a process of its build running
- **Symptom:** after a derived image build was stopped (it reached its time limit, or Hatchabot stopped), a process from one of its build steps is still running and using the CPU or holding a file.
- **Check:** `ps -eo pid,ppid,sid,args` shows the step's command with a session of its own (it, or a tool it ran, called `setsid`), and no `docker build` above it.
- **Cause:** the stop killed the build's process group only; a step that starts a session of its own is in no group of the build's, and outlived it.
- **Fix:** before upgrading, kill that process by its pid. After upgrading, a stop kills every process below the build first, then its group.
- **Fixed in:** `v2.193.0` (HB-1506).
- **Code:** `src/orchestrator/machines/derivedImage.ts` — `buildDerivedImage`; `src/util/processTree.ts` — `descendants`

### A default base image build keeps running on a Mac after Hatchabot crashed, and ends unseen
- **Symptom:** on a machine where Hatchabot runs under launchd (macOS), the service died without its stop (a crash, a force quit, `kill -9`) during a default base image build (one started without "candidate"). At the next start the build is said to be cut off, but it went on in the background and wrote to its log and tag. From `v2.193.0` the Activity row and the Hatchabot agent say "The default base image build for OpenClaw <version> was cut off by a restart, so it was not made the fleet default. It was still running after the restart, and was stopped before its end: build it again." (under a `HATCHABOT_IMAGE` pin to another tag: "… so hatchabot-runtime:latest was not moved to it. …", the runtime repository's `:latest`, which such a build moves), and the service log has "base build left running by the process before stopped". A candidate build is not found this way.
- **Check:** after the start, `ps -eo pid,pgid,args | grep build-runtime-image.sh` shows a build that began before the start.
- **Cause:** under launchd the build's process group outlives the service when it dies without its stop (under systemd the service's cgroup ends it). The next start did not look for it.
- **Fix:** before upgrading, kill that build's group (`kill -- -<pgid>`) and build again. After upgrading, the next start stops a default build left running and says so; build it again.
- **Fixed in:** `v2.193.0` (HB-1507).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `createRuntimeImages`, `leftRunningBuild`, `startBaseBuild`, `stoppedWords`

### An agent imported from an older file runs on this machine's derived image without the file's packages
- **Symptom:** an agent imported from a file exported by an older Hatchabot (one whose image recipe names no build inputs) was pinned to this machine's derived image of the same name with no question, and a tool the file's image had (a package such as `curl`) is missing in it.
- **Check:** the file's image recipe has the same lines and base name as this machine's derived image of that name (Settings → Advanced → Runtime images), but other packages.
- **Cause:** for a file with no build inputs, the import compared only the derived image's base name and lines, not the packages under them.
- **Fix:** before upgrading, change the agent's image, or rebuild this machine's derived image with the packages it needs. After upgrading, such a file is asked about ("a different image here already has the name <tag>"): choose the default image, or rename or delete the image here and import again, so the file's image is built.
- **Fixed in:** `v2.193.0` (HB-1513).
- **Code:** `src/orchestrator/machines/imageRecipe.ts` — `recordBuilds`, `sameImageHere`, `builtAsRecord`

### An import or a move to another server says the image is one "which this machine does not have", though it is there
- **Symptom:** importing an agent asks which image to use with "This agent is pinned to the image <tag>, which this machine does not have.", though `docker images` lists <tag> here, or with "It can't be built here (a different image here already has the name <tag>)" though no image of that name is listed. Or a move to another Hatchabot server fails with "<server> doesn't have the image <tag> and won't build it for this move", though that server has it. From `v2.193.0` the import says "which this machine has. It can't be pinned to it here (only this machine's owner can pin an agent to a particular image)", "and this machine already has an image of that name. It can't be built here (a different image here already has the name <tag>)", or "It can't be built here (the name <tag> is kept here for a different derived image, in Settings → Advanced → Runtime images)"; and the move says "<server> has the image <tag> but won't pin this agent to it for this move (only that server's owner can pin an agent to a particular image)" or "<server> has another image named <tag> and won't build this one over it for this move (…)" (a server on an older release still answers as before).
- **Check:** `docker images` (on the server that imports) lists the tag, or Settings → Advanced → Runtime images there lists a derived image of that name; and the import was by someone who is not that machine's owner, or the image or record of that name was built from other lines or packages than the file's.
- **Cause:** the question said the same words whether the image was missing or was there and could not be used.
- **Fix:** nothing is wrong: choose the default image (CLI: `--drop-pin` for a move), or have that machine's owner import it, or rename or delete the image there and try again. The words are fixed in the upgrade.
- **Fixed in:** `v2.193.0` (HB-1515).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `ImageDecisionNeeded`, `settleImage`; `src/api/data/transferRoutes.ts` — `registerTransferRoutes`; `src/orchestrator/transfer/migrate.ts` — `isDefiniteRefusal`

### Moving an imported agent to a runner builds its derived image again, though the runner has a copy
- **Symptom:** an agent imported here onto a derived image (the import built it on this machine's image, as a stand-in for the file's base) is moved to a runner that already has a copy of that image, and the move builds the image there again instead of using the copy.
- **Check:** before the move, `docker image inspect --format '{{index .Config.Labels "org.hatchabot.recipe"}}' <tag>` on the runner gave the same stamp as here, and after it the tag there names a new image id.
- **Cause:** the import stamped the image with the file's base, while the image's record here names the image it was built on; a move compares the copy's stamp with one made from the record, and they differed.
- **Fix:** nothing is lost: the build makes the same image, it only takes longer. After upgrading, images an import builds are stamped as their record names them; one an earlier import built may still be built once at its next move.
- **Fixed in:** `v2.193.0` (HB-1516).
- **Code:** `src/orchestrator/machines/imageRecipe.ts` — `buildRecipeOn`, `ensureImageOn`; `src/orchestrator/transfer/transfer.ts` — `buildPinned`

### The candidate build and the finished image report different memory engines

- **Symptom:** the build reports a baked engine, but the finished image shows “shared memory search only.” An agent using the image may have no memory search.
- **Check:** compare the build result with the engine label on that candidate. Run `docker image inspect --format '{{index .Config.Labels "org.hatchabot.embed-engine"}}' <candidate-tag>`. A value of `none` means the agent needs shared memory search.
- **Cause:** the build reported a different engine from the one the image contained.
- **Fix:** upgrade Hatchabot and rebuild the candidate. For an engine-free image, enable shared memory search in Settings → Hosts or configure the external embedder. Rerun the candidate gate before promotion.
- **Fixed in:** `v2.205.0` (HB-1799).
- **Code:** `src/api/machine/imageRoutes.ts` — `registerImageRoutes`. `src/openclaw/releaseLabel.mjs` — `buildRelease`, `needsSharedEmbedder`.

### The candidate gate reports a missing memory search provider on a numbered 2026.8 build

- **Symptom:** a candidate such as `2026.8.0-1` fails the memory provider check.
- **Check:** read the gate’s “memory keys under” line. A numbered 2026.8 build uses `memory.search`; the affected gate reports `agents.defaults.memorySearch`.
- **Cause:** the gate counted a numbered build as older than the base release when choosing the memory layout.
- **Fix:** rerun the gate with the updated Hatchabot scripts. They read the same configuration path as the seed.
- **Fixed in:** `v2.205.0` (HB-1801).
- **Code:** `scripts/candidate-gate.sh` — `MEMKEY`. `src/openclaw/releaseLabel.mjs` — `memoryKeyPrefix`.

### The candidate gate stops with “node: command not found” on a bundle install

- **Symptom:** the gate stops while reading the candidate image’s labels.
- **Check:** from the bundle’s Hatchabot folder, run `./.node/bin/node --version`. If it prints a version, the bundle has its private Node.
- **Cause:** an older gate looked for Node only on the shell’s search path.
- **Fix:** upgrade Hatchabot and rerun the gate from the installed bundle.
- **Fixed in:** `v2.205.0` (HB-1801).
- **Code:** `scripts/candidate-gate.sh`, `scripts/build-bundle.sh`.

### A custom published-image lookup throws when a runner lacks a version tag

- **Symptom:** ensuring the base image throws while a supplied published-image function reads the provider's image.
- **Check:** use a version tag absent from the runner. The same lookup is skipped when the tag already exists.
- **Cause:** the initial provider split called the supplied function without its provider receiver.
- **Fix:** use the adapter that binds the lookup to the provider that owns the runner.
- **Fixed in:** `v2.205.0` (HB-1666 pilot).
- **Code:** `src/providers/localDockerProvider.ts` — `LocalDockerProvider`; `src/providers/dockerImages.ts` — `ensureBaseImage`; `test/dockerCapabilityArgv.test.ts`

### Doctor reports the default runtime image missing on an install with a custom image

- **Check:** Compare the image named by `hatchabot doctor` with `HATCHABOT_IMAGE` in the service settings. On the Docker context used by the service, run `docker image inspect <configured-image>` with the full tag or digest.
- **Cause:** Older versions inspected the configured image but always printed `hatchabot-runtime:latest` when the inspection failed.
- **Fix:** Restore the configured image on the service’s Docker daemon if it is missing. After upgrading, doctor names the image it inspected.
- **Fixed in:** `v2.207.0` (HB-1893)
- **Code:** `src/doctor.ts` — `gatherFacts`, `doctorReport`.

### A runner rebuild still uses the previous default after Promote
- **Check:** reopen Runtime images. A runner marked behind lacks the selected image as its native default. An unconfirmed runner could not be checked.
- **Cause:** older releases only retagged the local Docker daemon. A runner may also have been offline during promotion, or its image copy may still be underway.
- **Fix:** Promote retags an existing copy only when its ID and platform match. For a missing copy, choose Install image on its Hosts row once the runner is reachable. A runner on another CPU can use a different published image ID. Check its install result for differences.
- **Fixed in:** `v2.208.0` (HB-0107).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `runnerDefaults`; `src/api/machine/imageRoutes.ts` — `registerImageRoutes`

### The CLI stops printing during a long derived image build

- **Check:** Run `hatchabot image log <name>` twice while derive or rebuild is quiet. If the last line advances and `hatchabot image list` still says BUILDING, the build is producing output.
- **Cause:** Older CLIs used the length of the last 20,000 characters to decide what to print. Once that window filled, its length stayed the same.
- **Fix:** Upgrade the CLI and server. Derive and rebuild follow the accepted build by byte position. Rebuild can reconnect even if the service restarts immediately after accepting it. A reader that falls behind sees the exact number of missed bytes. If a build fails before opening its log, read the reason printed by the command. After a restart, use `hatchabot image list` for the outcome. `hatchabot image log <name>` shows the latest saved tail, which can belong to an earlier build.
- **Fixed in:** `v2.209.0` (HB-1348).
- **Code:** `src/cli.ts` — `streamImageBuild`. `src/orchestrator/machines/derivedImage.ts` — `BuildLog`.

### Deleting an image interrupts an import or a move that builds it

- **Check:** Look for a build failing to check or name its image while someone deleted the same tag.
- **Cause:** Delete could remove the temporary tag before the build inspected it.
- **Fix:** Retry the move or import. On the same provider, Delete reports a conflict through cleanup of the temporary tag. If two installations share a Docker daemon, wait for builds on both to finish before deleting.
- **Fixed in:** `v2.209.0`.
- **Code:** `src/orchestrator/machines/imageRecipe.ts` (`imageTagTurn`), `src/api/machine/imageRoutes.ts`.

### An imported derived image disappears from Derived images

- **Check:** After an import reports success, look for its pinned tag in Runtime images and its recipe in Derived images. On affected releases the tag can exist with no recipe if Delete was already removing that name.
- **Cause:** The import claimed the recipe row before waiting for Docker. Delete could erase the row while the import waited.
- **Fix:** Upgrade and retry the import after Delete finishes. Retry a 409 once the other build or deletion finishes, even if the destination runner already has the image. If Delete reports a build-log removal error, correct the log directory’s permissions or filesystem error and retry Delete. The recipe stays available until cleanup succeeds. If the row was already lost, restore the original recipe before rebuilding.
- **Fixed in:** `v2.210.0` (HB-1942).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `buildPinned`. `src/api/machine/imageRoutes.ts` — `registerImageRoutes`.

### Docker has only the temporary tag from an interrupted image build

- **Check:** After a restart, compare the intended tag in Runtime images with Docker’s tags. If the page marks the tag **interrupted build**, Hatchabot recognized its recipe record or build label on the temporary image. Another project can use the same check repository.
- **Cause:** A first build can stop after Docker gives it the temporary name. Older releases omitted it from Runtime images and reported a conflict after successfully deleting its last name.
- **Fix:** In Runtime images, find the intended tag marked **interrupted build** and choose Delete. This also works when the intended tag is the configured default. If a retry published the final tag while the dialog was open, cleanup returns a conflict and keeps the published image. Refresh the list. If a container holds the last name of either image, follow the instructions under **Used by** first. Retry the import or move to build a usable image.
- **Fixed in:** `v2.210.0` (HB-1945).
- **Code:** `src/api/machine/imageRoutes.ts` — `registerImageRoutes`. `src/orchestrator/machines/runtimeImages.ts` — `imageBlockers`.

### Doctor still reports a pinned image missing after an image upgrade

- **Check:** Compare the full `HATCHABOT_IMAGE` reference with the tag that the upgrade built. Inspect the configured reference as the service user on the service's Docker daemon.
- **Cause:** The old repair command built the current release's image. A custom tag or digest could remain missing even when that build succeeded.
- **Fix:** Run the printed `hatchabot doctor --repair-image` command as the service user. It reloads this install’s Docker settings and context and first looks again: an image that is there after all is left as it is (a newer `:latest` is never moved back). A missing one is fetched as setup fetches a missing image (`scripts/build-runtime-image.sh`): the default as this release’s pinned OpenClaw version, never npm’s newest, and a known OpenClaw version tag as that version alone, leaving `:latest` where it is. It needs no running service, and an agent pinned to the tag does not stop it. Other pins are pulled by their exact reference. It returns success only after inspecting that reference on the service daemon. If repair fails, restore the original image there and rerun doctor.
- **Fixed in:** `v2.210.0` (HB-1909).
- **Code:** `src/doctor.ts` — `doctorReport`, `repairRuntimeImage`

### An import of an agent pinned to an image says the image "is busy on this machine", and the file must be sent again

- **Symptom:** importing a copy (a Download, a restore, or a move from another Hatchabot) of an agent pinned to an image answers 409 "The image … is busy on this machine. Wait for it to finish, then import again." Its upload is undone, so the whole file goes again. It happens most when a script imports several copies pinned to the same image at once.
- **Check:** something else had that image's turn when the import came to pin it: another import or move of an agent on the same image, a Delete of it, or a build of it (Runtime images, Derived images). On affected releases the refusal comes at once, after the upload; on fixed ones only after about a minute of waiting.
- **Cause:** v2.210.0 checked the image's turn once, after the upload, and refused at once when another import, a Delete or a build held it.
- **Fix:** Upgrade. An import that pins the image now waits for the image's turn for up to a minute, then looks at the image again in that turn: one deleted meanwhile is asked about as an image this machine does not have, never pinned, and one rebuilt meanwhile is checked again against the copy's OpenClaw, so a copy is never pinned to an image too old to read it. Past a minute (a long build), it is refused with the same words: import it again once that build or Delete has finished. An import that builds its image, and one that comes while that image's Derived images record is still building, are still refused at once (HB-1965).
- **Fixed in:** `v2.211.0` (HB-1962).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `importAgentInner` (`pinOnTarget`). `src/orchestrator/machines/imageRecipe.ts` — `imageTagTurn` (`within`), `IMAGE_TURN_WAIT_MS`.

### An agent imported while a base candidate was being built runs the new candidate, not the image it was imported onto

- **Symptom:** an agent imported (a Download, a restore, or a move from another Hatchabot) pinned to a base image tag such as `hatchabot-runtime:2026.7.9` while a candidate of that same version was being built (Settings → Advanced → Runtime images) runs the newly built image after its next rebuild, though nobody tried the candidate on it; or the build is refused once the import is done: "… is pinned by …".
- **Check:** the import finished while the candidate build was running, and both name the same tag.
- **Cause:** on affected releases the build checked that no agent pinned its tag when it was asked for, then built and tagged the image with no turn of the tag: an import that came meanwhile pinned the image under the tag, which the build then replaced.
- **Fix:** Upgrade. A base build checks the tag's pins and builds and tags the image in the tag's turn, as a derived image's build does: an import pinned to the tag that comes meanwhile waits for the build (a minute at most, then it is refused as "busy": import it again once the build has ended) and is pinned to the new image; one that would build its image is refused at once, as before (HB-1965). A build asked for while an import of that tag has the turn is refused: "… is in use here just now: an import of an agent on it, or a build or deletion of it, is under way. Try again once that is done." An agent imported that way on an affected release stays on the new image: pin it to another version if it should not run it (Settings → Advanced → Runtime images). `hatchabot upgrade-image` builds with the script, outside the app, and takes no turn.
- **Fixed in:** `v2.211.0` (HB-1966).
- **Code:** `src/api/machine/imageRoutes.ts` — `'/v1/runtime/build'`, `tagRefusal`, `buildRefusal`. `src/orchestrator/machines/runtimeImages.ts` — `startBaseBuild`, `localImageTurn`.

### A base image build removes the image it just built: "runs 'OpenClaw … ', not OpenClaw …", though the line names that version

- **Symptom:** building a base image (Settings → Advanced → Runtime images, or `scripts/build-runtime-image.sh`, `hatchabot upgrade-image`) ends with `✗ hatchabot-runtime:<tag> runs 'OpenClaw <version> …', not OpenClaw <version>. Removing it.`, and the quoted line names the version asked for; or the candidate gate (`scripts/candidate-gate.sh`) says `FAILED — image <tag>, runs 'OpenClaw <version> …'` at the step `the container runs the candidate image, and openclaw --version agrees`.
- **Check:** the image's version line is long: `docker run --rm --network none --entrypoint openclaw <image> --version | head -1 | wc -c` is in the tens of thousands. A short line that names another version (`2026.9.80` for `2026.9.8`) is an image that really runs another OpenClaw (HB-0339). Since the fix, a `--version` that exits with an error is refused even when it prints the version: `…, and its openclaw --version exited N: not a working OpenClaw <version>.` (the gate: `(openclaw --version exited N)`); `docker run --rm --network none --entrypoint openclaw <image> --version; echo $?` shows it, and that image's CLI is broken, not misread.
- **Cause:** the line's words were piped to `grep -q`, which stops reading at its first match. Under `pipefail` the `sed` still writing the rest of a line longer than a pipe holds died of SIGPIPE, and the check read that as "not that version" (the same as HB-0502 in promote.sh). The exit status of `openclaw --version` itself was dropped (`| sed -n 1p || true`).
- **Fix:** upgrade and build again: the words are read whole, then looked in, and the status of `--version` is kept.
- **Fixed in:** `v2.211.0` (HB-2020).
- **Code:** `scripts/build-runtime-image.sh` — `RUN_WORDS`, `RUNS_STATUS`, `not_used`; `scripts/candidate-gate.sh` — `run_words`, `runs_status`

### A base image build with `EXTRA_PACKAGES` on more than one line removes a package, or names its tag with a line break

- **Symptom:** `EXTRA_PACKAGES` in the service's settings holds names on lines of their own, as a value copied from a list may. A name ending in `-` on a later line (`jq`, then `curl-`) passed the check, and apt removed that package from the image (the HB-0972 refusal judged the value a line at a time and passed it when any line did). Without `IMAGE_TAG` the tag the script wrote had the line break in it, and the app named a different tag than the build wrote.
- **Check:** `printf '%s' "$EXTRA_PACKAGES" | wc -l` is more than 0 where the build runs (the service's settings, or the shell that ran the script).
- **Cause:** the script matched the value with `grep`, which judges each line alone, and wrote the value into the tag and the build as it was.
- **Fix:** upgrade. Spaces, tabs and line breaks all part names now; each name is judged (`EXTRA_PACKAGES must be space-separated apt package names (none ending in -, which removes a package).` for a `curl-` on any line), and the list goes to the build and its tag as one line, a space between names, as the app writes it, so `jq` and `curl` on two lines build the image `jq curl` does. Or put the names on one line.
- **Fixed in:** `v2.211.0` (HB-2020).
- **Code:** `scripts/build-runtime-image.sh` — `APT_NAME`, `PKGS`; `src/orchestrator/machines/runtimeImages.ts` — `baseBuildTag`

### Derived images lists an image as ready that is only on a runner, or an import onto a runner changed an image of this machine
- **Symptom:** after a restore or an import with `--host <runner>` of an agent on a derived image, Settings → Advanced → Derived images lists that image as ready, though `docker images` on this machine has no `hatchabot-runtime:derived-<name>`; or an image this machine had already lost its "+ base packages:" or showed FAILED after an import of the same image onto a runner failed; or a Rebuild here of an image first built on a runner failed and left it FAILED, after which a Download of the runner's agent carried no recipe for its image.
- **Check:** on this machine, `docker image inspect hatchabot-runtime:derived-<name>` says no such image while the runner has it; or the image's row changed (its base packages, its status, its build time) at the time of an import onto a runner.
- **Cause:** one record per image name serves the whole Hatchabot, and a build of the image on a runner wrote it as a build here did: a new name's record looked like this machine's, a READY record was rewritten with the runner's base and packages (or marked FAILED when that build failed), and a failed Rebuild here of a runner's record took its lines out of every export.
- **Fix:** upgrade. A derived image's record now names the machine of its own build: this machine, a runner, or none known (every record from before the upgrade). Only its own build writes it; an import onto any other machine builds a copy there, stamped as the record, and leaves the record as it was. An image of its name on a machine that is not the record's is taken only as a copy (with the record's stamp, or with none, as older releases left copies); one stamped from older lines is built again when the import builds. A Rebuild here of a record that is not this machine's (a runner's, or one from before the upgrade) builds here and writes the record only once it succeeds: while it runs, the image lists show it building what it builds; a failure, or a restart in the middle, leaves the record as it was, and its creator is told "Nothing changed: the image is as it was." "Without base packages" lets them go only when that build succeeds. If the service stops in the moment such a build's image takes its tag, before the record is written, the record stays as it was while this machine's tag holds the new build: for a runner's record that image is then a copy of other lines, which an import or a move here builds again; for one from before the upgrade it is taken as the record's, so an import of the old lines may be pinned to it and a Download names the old lines. Press Rebuild again: once it succeeds, the record and the image agree. A move to a machine waits while a build of its image's name is under way there, then judges what that build left. Settings → Advanced → Derived images and `hatchabot image list` say where an image's own build is when it is not this machine ("built on <runner>", "built on a runner since removed", or "not on this machine (built on a runner before this release?)" for a record from before the upgrade whose tag this machine does not have), and ↻ Rebuild (and `hatchabot image rebuild`) says it builds it on this machine, which makes it this machine's only if that build succeeds; while it runs, both lists say "building on this machine". Such a Rebuild that fails, or that a restart cuts off, leaves the image ready, with "✗ Its last Rebuild here did not finish: … Nothing changed: the image is as it was." under its row (`hatchabot image list`: "its last Rebuild here did not finish, so nothing changed: …"; "interrupted by a restart — press Rebuild" after a restart), and `hatchabot image rebuild`, following one a restart cut off, ends with "This Rebuild of <name> did not finish: … Nothing changed: the image is as it was." where it said a newer build had started; a Rebuild that succeeds clears the note. Runtime images lists this machine's image of a runner's derived image as "derived · a copy, its own build is on <runner>", with no status or base (those are the runner's build's): its 🗑 deletes it as a tag, refused while an agent on this machine uses it or an agent of the runner is moving here ("pinned, moving here from <runner>"), and the record and the runner's image stay; the Hatchabot agent's delete_base_image refuses it before asking while a Rebuild here of it runs, or when this machine has no copy. Deleting a runner's record (🗑 under Derived images, `hatchabot image rm`, or the Hatchabot agent's remove_image) forgets the record, never touches the runner, and says what it leaves (its question already says the runner's image stays, and one built on a runner since removed, or not on this machine, is not said to be removed from docker): "Its image stays on <runner>: docker rmi hatchabot-runtime:derived-<name> there frees the space, once no container there uses it." An import's question names the machine it would build on ("Build this image on <runner>?" in the page, "Build this image on <runner> (it runs as root while building)? [y/N]" in the CLI), and so do its words when that machine's images could not be read, already have another image of the name, or its turn of the tag is busy, where they said "here" or "this machine". **Rolling back** to v2.210.0 is safe: the three new schema steps (159 to 161) only add; that release ignores the new columns, and any change it makes to a record's lines, base, packages or build time makes the record name no machine again, so after the upgrade back it is judged as before, on this machine. It shows a record's error only when the record FAILED, so the note of a last Rebuild that did not finish is not shown there, and a Rebuild there clears it. A page left open from before the upgrade still draws a copy's row (the row keeps the record's status and base for it). To say whether a record from before the upgrade is on this machine, the list reads this machine's images once and keeps them five minutes, or until a build here ends; it never waits more than three seconds for Docker.
- **Fixed in:** `v2.211.0` (HB-1572).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `buildPinned`, `settleImage`, `ImageDecisionNeeded`, `atTarget`; `src/store/derivedImageReads.ts` — `finishDerivedRow`, `forgetDerivedMachine`, `noteDerivedRebuildRow`; `src/store/schemaVersion.ts` — `SCHEMA_STEPS`; `src/orchestrator/machines/runtimeImages.ts` — `buildDerived`, `pendingBuild`, `listDerived`, `copyOf`, `leftBehind`, `imageBlockers`, `LOCAL_TAGS_KEEP_MS`; `src/orchestrator/machines/imageRecipe.ts` — `copyOfRecord`, `recordIsOn`; `src/cli.ts` — `derivedMachineWords`, `imageBuildQuestion`, `streamImageBuild`; `web/app/images.js` — `loadDerivedImages`, `renderRuntimeList`; `web/app/templates.js` — `imageDecision`

### A runner's Install image installed another image than the one checked, or replaced the runner's other version tags

- **Symptom:** after Install image or Update image (Settings → Hosts), the runner's default runs another OpenClaw than this machine's default ran when the Install began (a Promote or Make default here while it copied), and agents there already on 2026.8 or newer fail at their next rebuild because the older OpenClaw cannot read their data. Or, with `HATCHABOT_IMAGE` set to a repository with no tag (`hatchabot-runtime`), the runner's other tags of that repository (such as `hatchabot-runtime:2026.7.1-2`) name this machine's images after an Install.
- **Check:** on the runner, `docker image inspect --format '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}' hatchabot-runtime:latest` names another version than this machine's default had at the Install's start (Activity lists the Install and the Promote after it). For a repository with no tag, `docker image ls hatchabot-runtime` on the runner lists tags whose ids are this machine's images.
- **Cause:** Install checked this machine's image by its name, then copied the name again later: `docker save` read whatever the name named by then, which nothing had checked against the runner's agents. And `docker save` of a repository with no tag writes every tag of it, which `docker load` on the runner put over the runner's own.
- **Fix:** upgrade. Install reads this machine's image once, by its id, and gives that id a private name, the stage: `<repository>-check:<uuid>`, where `<repository>` is that of `HATCHABOT_IMAGE` (`hatchabot-runtime-check:<uuid>` for the default name). Only the stage is copied, or made on a runner of another CPU; a name that is not one tagged name is refused before anything is copied. Before any byte moves, the agents that would run the image are asked: on the runner, on any other row of the same Docker, and on rows whose Docker has not answered since Hatchabot started (one of them may be that runner under another address). The runner's own name moves only once the copy there is checked against what was read here (its OpenClaw, extra packages, user, CPU and build inputs) and against the agents that follow that name at that moment. The page says how it ended at once; the stages are being removed on both machines by then, and a second Install to that runner waits for that (15 seconds at most on each machine) rather than being refused. What it can say instead:
  - "…, which cannot read the data of agents already on 2026.8 or newer that would run it as <image> on <runner>'s Docker (on <machine>: <agents>; …)": each agent under the machine it was counted on; make this machine's default 2026.8 or newer first, then install.
  - "…, and the OpenClaw version of <agent> on <machine> could not be read: <machine>'s Docker has not answered since Hatchabot started, so it may be the Docker <runner> is on. Nothing was installed": wake that machine and Check it (Settings → Hosts → Check), then Install again; or pin that agent to an image of its own. A runner that is gone for good: delete its agents, which Delete then offers to do without it (`runners.md`, "An agent on a machine that is gone for good cannot be deleted"), then remove it (Settings → Hosts).
  - "The copy on <runner> could not be confirmed as the image checked here (…)": Install again; if it repeats, the runner's Docker changed the image as it loaded it (look at its daemon's settings).
  - "<image> on <runner> was changed by something else while the copy was made": something else wrote that name there meanwhile; Install again if this machine's image should go there.
  - "<image> is being made on <runner> just now (Install image from this machine, …)": today only a second Install to the same Docker holds that name (the runner added again under another address); install again once the first is done.
  - "Hatchabot was stopping when the copy to <runner> was done": install again once it is back.
  - "This machine's default image is named by its digest (…)": a copy cannot carry a digest name, so the runner pulls that image from its registry itself when an agent there is made, or by hand (`docker -H <runner address> pull <that name>`).

  On a runner already hit, Install image again once this machine's default is the image you want, or point its tag back by hand (`docker -H <runner address> tag <image id> hatchabot-runtime:<tag>`). Stages left behind go by themselves: one a restart left on a runner at the next Install to that runner (three tries; a stage Docker refuses to remove, as the last name of an image a container still uses, is then left), and this machine's at the next Install to any runner (ten at a time, never one on an image a container uses). Any left over shows in `docker image ls <repository>-check` on that machine (the list in Settings → Advanced → Runtime images never shows them) and goes with `docker rmi` of its name. Going back to a release before this one: it never removes stages, so remove any left the same way.
- **Fixed in:** `v2.211.0` (HB-2032).
- **Code:** `src/orchestrator/machines/imageInstalls.ts` — `createImageInstalls`, `installStage`, `STAGE_TRIES`, `UNSTAGE_MS`; `src/orchestrator/machines/derivedImage.ts` — `INSTALL_STAGE`; `src/orchestrator/machines/runtimeImages.ts` — `ownsCheckTag`; `src/orchestrator/machines/runnerSetup.ts` — `installRuntimeImage`; `src/providers/imageCopy.ts` — `oneTaggedName`, `copyImage`; `src/orchestrator/machines/tagPublish.ts` — `followersOf`, `publishTag`

### A runner stays "behind" in Runtime images although Install image has just finished there
- **Symptom:** Settings → Advanced → Runtime images and `hatchabot image tags` say "<runner>: behind" for ever. Install image there ends well and changes nothing, and after a Promote that runner's agents are not among those offered a rebuild.
- **Check:** run `docker image inspect --format '{{.Id}} {{.Architecture}} {{index .Config.Labels "org.agentclaw.openclaw-version"}} {{index .Config.Labels "org.hatchabot.release"}}' hatchabot-runtime:latest` here and, with `docker -H <runner address>`, there: the same OpenClaw under another id, and there a Hatchabot release (the last word) no older than here.
- **Cause:** the two images were compared by their ids, and each Docker gives an image its own. A runner on another CPU has the published image made for that CPU, and one that keeps its images another way (containerd's image store) gives the very same files another id.
- **Fix:** nothing is wrong on that runner; its agents run the image they should. After upgrading, a runner is "behind" only when its default is another image: other files or settings, or, on another CPU, another OpenClaw, other extra packages or an older release's build. Such a runner needs Install image. When Check in Settings → Hosts offers no button for it, as its OpenClaw is the same, `POST /v1/hosts/<id>/install-image` starts it.
- **Fixed in:** `v2.212.0` (HB-2130).
- **Code:** `src/orchestrator/machines/runtimeImages.ts` — `createImagePromotion`, `runnerDefaults`, `sameThere`

### The first agent on a machine fails to set up, or a first Move or Rebuild there stops the agent for minutes and fails, and the second try works
- **Symptom:** with HATCHABOT_IMAGE naming an image in a registry (a tag or `@sha256:…`), the first new agent, Move or Rebuild on each machine takes minutes and ends "Setting up the agent workspace failed."; a moved or rebuilt agent does not answer all that time. Trying again works. From this fix on, a pull that cannot be done says "The runtime image … is not on …, and it could not be pulled there: …" instead.
- **Check:** `docker image inspect <HATCHABOT_IMAGE>` (with `docker -H <runner address>` for a runner) says "No such image" before the first try.
- **Cause:** the image was pulled only as the agent's container was set up, after its settings were written. An image that is not there names no OpenClaw version, so they were written as for one from before 2026.8, which a newer one does not start with; and a Move or a Rebuild had stopped the agent by then.
- **Fix:** upgrade: the image is pulled first, while the agent goes on running, and its Setup log says so ("getting its runtime image onto …"). Before that, run `docker pull <HATCHABOT_IMAGE>` on the machine, or try again. When the message says the pull failed, nothing was stopped by a Move or a Rebuild: the words after "pulled there:" are Docker's own (no network, a full disk, or a registry that wants a login: run `docker login` on Hatchabot's machine, as the user its service runs as, since its docker sends that login for a runner too). An image built here (`hatchabot-runtime:…`) is in no registry: use Install image in Settings → Hosts for a runner, or build it on this machine.
- **Fixed in:** `v2.213.0` (HB-2226).
- **Code:** `src/orchestrator/provisioning/buildImage.ts` — `imageToBuildOn`; `src/providers/dockerImages.ts` — `pullIfMissing`; `src/orchestrator/transfer/moveHost.ts` — `moveInner`; `src/orchestrator/provisioning/rebuild.ts` — `readForRender`; `src/orchestrator/provisioning/runtimeSpec.ts` — `buildRuntimeSpec`
