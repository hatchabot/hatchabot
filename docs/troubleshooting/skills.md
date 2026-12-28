# Troubleshooting: Skills

Covers: choosing an agent's skills, updating them and their history, skill practice, and the Images skill.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Skills

### A selected skill is not available, or an unchecked skill can still use its tools
- **Check:** open the agent's Advanced → Skills. Compare saved choices with the last build, then press Check availability on a running agent. This reports instruction visibility and missing prerequisite categories, not a successful task. Google account presence does not test sign-in or scopes; a browser enabled in configuration does not prove it runs. Web-tool permissions vary by conversation and remain unchecked.
- **Cause:** saving choices does not change a running conversation. Provisioning creates missing skill files and updates only catalog entries' enabled switches; customized files and unrelated settings stay intact. Selecting instructions cannot satisfy missing tools or accounts. Disabling them is not access revocation. Failed or interrupted reads leave availability unknown.
- **Fix:** save and rebuild, or let the stopped agent apply the choices at its next start, then start a new conversation. Use Connections or Browser settings for the corresponding missing prerequisite. Inspect customized skill files and OpenClaw policy for other restrictions. Retry unknown readings after its current operation finishes. To revoke access, disconnect the account or disable the relevant tool in its own settings.
- **Fixed in:** `v2.187.0`
- **Code:** `src/orchestrator/skills/skills.ts` — `skillsView`, `skillsEditable`, `skillStatusReads`; `src/orchestrator/skills/skillsStatus.ts` — `readSkillsStatus`; `src/openclaw/workspace.ts` — `buildWorkspaceSeed`; `src/openclaw/configWriter.ts` — `buildConfigCommands`

### An agent looks for a command-line program in the tool catalog, or treats a shell command as JavaScript
- **Check:** its conversation's tool trace shows a catalog lookup for a CLI such as gog or call-agent, or a JavaScript syntax error from a raw shell command passed to the Code Mode exec tool. Do not infer this cause from a generic task failure.
- **Cause:** Code Mode exposes JavaScript tool calls. A command-line program must run through the shell exec function inside that JavaScript; its session identifier is different from a waiting Code Mode cell's run identifier. Older managed install notes did not explain this for non-Google tools.
- **Fix:** rebuild or start the agent to refresh its managed Installing tools section, then use a new conversation. The notes explain skill reads, catalog handles, shell commands and polling. They do not grant missing tools. Scripted tests exercise the pinned protocol; ordinary-model use still requires the live skills acceptance test.
- **Fixed in:** `v2.187.0`
- **Code:** `src/openclaw/skills.ts` — `SKILL_TOOL_GUIDANCE`; `src/openclaw/workspace.ts` — `installConventionsSection`, `withInstallSection`; `src/orchestrator/files/agentsMd.ts` — `syncDataSourceDocs`; `scripts/skills-contract.ts` — `loadPinnedContract`

### A skill update is refused, or the installed version is unknown
- **Check:** open Advanced → Skills → Preview, update and try. Compare the installed text, catalog text and version status. Refresh a stale preview. A customized file or one without a matching recorded baseline is deliberately excluded from ordinary updates.
- **Cause:** automatic replacement would discard edits or assume an unrecorded version. Every explicit change compares the current file and its history with the preview. Rebuilds seed missing baseline metadata but do not overwrite existing instructions or history.
- **Fix:** keep the customization, or review the comparison and explicitly choose Replace with catalog. Restore previous instructions reverses the last change; five previous copies are retained. Unknown version is not proof of a damaged file. A per-skill lock left by an operation that was cut off (the agent or machine stopped) gives way by itself since v2.191.0: at once after a reboot or once its process is gone, otherwise within 2 minutes; every preview and change until then says `The skill changed or another file action is running. Read its preview again before continuing.` Before upgrading, stop the agent, inspect its instructions and history in Files, and have the machine administrator remove only the stale `.hatchabot-skills/<skill>.lock` directory after confirming no operation is running. Refresh before another change.
- **Fixed in:** `v2.187.0`; a lock left by a cut-off operation gives way by itself in `v2.191.0` (HB-0958).
- **Code:** `src/orchestrator/skills/skillFiles.ts` — `readSkillFile`, `mutateSkillFile`, `skillFileScript`, `lockAt`, `removeLock`; `src/openclaw/workspace.ts` — `buildWorkspaceSeed`; `src/orchestrator/skills/skills.ts` — `skillFileContext`

### A skill practice task is unsupported, times out, or cannot verify instruction use
- **Check:** read the practice result and its observed-read counts. A completed answer without evidence for both instructions and sample material is not a verified practice result. Check the runtime version and model harness; the initial implementation targets OpenClaw 2026.9.8's built-in agent runner.
- **Cause:** practice confines tools to a temporary workspace and refuses model harnesses that cannot honor that boundary. The source can fail or exceed the model-run deadline. The response-token setting is not a total dollar budget, and failed attempts may still use paid tokens.
- **Fix:** check the configured AI source and compatibility, refresh the instruction preview, and wait two minutes before another attempt. Use the regular conversation for tasks needing real services; a practice result does not test those accounts, permissions or providers.
- **Fixed in:** `v2.187.0`
- **Code:** `src/orchestrator/skills/skillTrials.ts` — `describeSkillTrial`, `runSkillTrial`, `skillTrialScript`; `src/orchestrator/skills/skills.ts` — `skillTrialNext`; `web/app/channels.js` — `v2SkillTry`

### Skill history becomes unreadable after saving large escaped instructions
- **Check:** a skill file remains within the 64 KiB limit, but repeated updates with many backslashes or control characters make Preview or Restore previous instructions report that its history is too large.
- **Cause:** JSON escaping can expand each stored byte sixfold; the history reader's limit was smaller than five valid saved copies.
- **Fix:** allow the bounded worst-case encoding size of all five backups and their metadata. File-size and retained-history limits remain enforced.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/skills/skillFiles.ts` — `skillFileScript`, `META_MAX`

### Restored custom skill instructions incorrectly offer an ordinary catalog update
- **Check:** explicitly replace a customized skill with the catalog, then restore its previous instructions. The restored custom file must be marked customized and require an explicit replacement.
- **Cause:** a rollback baseline with no known catalog version was treated as an old catalog version eligible for ordinary Update.
- **Fix:** unknown-version baselines remain customized. An ordinary update cannot discard the restored custom instructions.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/skills/skillFiles.ts` — `skillFileScript`, `mutateSkillFile`

### Skill practice answers contain replacement characters instead of accented text or emoji
- **Check:** a completed practice result contains replacement characters where the runtime emitted valid UTF-8; the bytes of a character arrived in separate stdout chunks.
- **Cause:** the runner decoded each chunk separately, losing characters split at a chunk boundary.
- **Fix:** retain bounded stdout byte chunks and decode the complete result once. The combined stdout and stderr limit still applies.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/skills/skillTrials.ts` — `skillTrialScript`

### A failed skill practice connection allows another operation while its remote task may still run
- **Check:** the Docker or SSH execution client exits abnormally without a timeout flag while practice is running. The operation must remain busy until the remote task's bounded deadline.
- **Cause:** nonzero client exits released the lifecycle lock immediately, unlike thrown connection failures or explicit timeout flags.
- **Fix:** retain the lock through the same remote deadline for every abnormal execution exit, then report unavailable. This avoids treating a lost connection as proof that the remote task stopped.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/skills/skillTrials.ts` — `runSkillTrial`

### Repeated failed skill updates remove older rollback choices
- **Check:** retry a replacement that fails before changing the current instructions. The retained history should not fill with identical copies of those unchanged instructions.
- **Cause:** each attempt inserted another backup of the same current content, evicting a different older copy from the five-entry history.
- **Fix:** reuse an identical latest snapshot and retain its known catalog version when an interrupted operation has made the current version uncertain.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/skills/skillFiles.ts` — `skillFileScript`

### A skill update reports success after its directory was replaced during the operation
- **Check:** the workspace or skill directory is renamed and replaced while a preview or update is running. A changed live path must cause a conflict instead of success for the detached old directory.
- **Cause:** open directory descriptors remained valid after a rename, so an operation could read or write the old tree without noticing that the visible path now referred elsewhere.
- **Fix:** verify each opened directory's parent binding before reads, writes and successful completion. Refresh the preview after a conflict.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/skills/skillFiles.ts` — `skillFileScript`, `assertDirectories`

### Practice says the runtime does not support it, on every agent
- **Symptom:** after an OpenClaw upgrade, Practice says `This runtime or model harness does not support the isolated practice check.` on every agent.
- **Check:** `openclaw --version` in the agent is not 2026.9.8.
- **Cause:** Practice runs only on the release whose transcript place was checked.
- **Fix:** after upgrading the words name both versions. An older OpenClaw: rebuild the agent onto an image with 2026.9.8 (its Advanced tab, under Runtime: pick the Image and press Pin & rebuild). A newer one (a numbered build such as 2026.9.8-2 counts as newer): a later Hatchabot release lets it in once checked.
- **Fixed in:** `v2.191.0` (HB-1253).
- **Code:** `src/orchestrator/skills/skillTrials.ts` — `skillTrialScript`, `practiceReleaseWords`

### Practice now and then says the runtime does not support it, while the machine is busy
- **Symptom:** Practice says `This runtime or model harness does not support the isolated practice check.` on an agent whose OpenClaw is 2026.9.8, and works at another time. Pressed again at once, it says `Wait two minutes between practice tasks on this agent.`
- **Check:** in the agent, `openclaw --version` names 2026.9.8, but takes more than 5 seconds while the machine is busy (an image build, several rebuilds).
- **Cause:** Practice first asks the runtime which release it is, and gave it 5 seconds. A later answer was taken for a release without practice. The two minutes between practice tasks were counted from that refusal too, though no task had run.
- **Fix:** press Practice again when the machine is quieter. After upgrading it waits 20 seconds for the release. When none came it says "Practice did not start: OpenClaw in the agent did not say which release it is within 20 seconds …", and neither that nor a refusal starts the two minutes: nothing was run.
- **Fixed in:** `v2.212.0` (HB-1250 and HB-1421).
- **Code:** `src/orchestrator/skills/skillTrials.ts` — `skillTrialScript`; `src/orchestrator/skills/skills.ts` — `skillTrialNext`

### Practice says it could not finish, on every agent of an AI source
- **Symptom:** a skill's Practice answers `Practice could not finish. Check the running agent and its AI source, then try again.` within seconds, on agents that answer their conversations normally. The candidate gate ends with "Practice stays on OpenClaw 2026.9.8: could not check: the practice did not finish (unavailable)".
- **Check:** the agent's timeline: since the fix, the `skills.practiced` event carries a `reason` beside `unavailable` (`release_unread`, `model_unknown`, `run_failed`, `run_output`, `threw`, `cleanup`, `exec_lost`, `exec_failed`, `answer_unreadable`). Before it, nothing said why.
- **Cause:** Practice runs `openclaw agent exec` with plugins off, and OpenClaw 2026.9.8 knows the models of some providers (Anthropic's) only through the provider's plugin, so the run ended at once with "Unknown model", which Practice reported as `unavailable` with no reason.
- **Fix:** upgrade. Practice names the agent's model to the isolated run (an entry under the provider's models in the run's own settings, plugins still off), and a practice that cannot finish says which step failed, as a fixed word.
- **Fixed in:** `v2.198.0` (HB-1596).
- **Code:** `src/orchestrator/skills/skillTrials.ts` — `skillTrialScript`, `runSkillTrial`, `PRACTICE_REASONS`; `scripts/practice-check.ts`

### Practice says use of the skill could not be verified
- **Symptom:** a skill's Practice ends with `The model answered, but use of both the skill and sample material could not be verified.`, some of the time, mostly on a skill whose instructions were customized; its answer is otherwise right.
- **Check:** the agent's timeline: the `skills.practiced` event has status `not_observed`. The practice's answer may say that part of the skill does not apply, or that it will not follow instructions found in a file.
- **Cause:** Practice proved its reads by lines it added to its copies of the skill and the sample, telling the model to append a mark to its answer. A model dropped the skill's line together with a last section that did not apply to the practice task, or refused both lines as instructions injected through a file.
- **Fix:** upgrade. The copies hold only the marks, and the practice's own request asks the model to copy them. Before upgrading, press Practice again: most runs pass.
- **Fixed in:** `v2.198.1` (HB-1609).
- **Code:** `src/orchestrator/skills/skillTrials.ts` — `skillTrialScript`

### A skill chosen on another page is off again after a later save
- **Symptom:** a skill was ticked (or cleared) and saved on one page, a phone for example, while the agent's Skills were open on another one. After a save there of a different skill, the first choice is back to what it was before.
- **Check:** the agent's Setup log has two `skills.selected`; the second one is without the first one's choice.
- **Cause:** Save selection sent every tick of the list, and those not touched went along as they were when the list was read.
- **Fix:** upgrade: a skill left as the list showed it keeps what it is now, and Recheck shows it beside what is ticked and not saved yet. Until then, press Recheck before you change the list, or tick the skill again.
- **Fixed in:** `v2.212.0` (HB-2211).
- **Code:** `src/orchestrator/skills/skills.ts` — `save`; `web/app/channels.js` — `v2SkillsRead`, `v2SkillsSave`

### The Images skill is enabled but the agent cannot generate an image
- **Symptom:** the agent can draft an image brief but lacks an image tool or usable provider, or setting its default image model is refused.
- **Check:** use Skills → Check availability for the selected Image generation skill, or ask the running agent to inspect image_generate with action list. A configured provider is not proof of billing or generation; an unreadable or refused inspection stays unchecked. Check its provider authentication and installed configuration schema; passing Practice only proves brief drafting. A real image request and an attachment that opens are needed to prove generation.
- **Cause:** selecting the skill supplies instructions, not provider access. Claude chat credentials alone do not enable image generation. The previous skill also named a legacy configuration setting on OpenClaw 2026.9.8 (HB-1615).
- **Fix:** configure supported provider authentication through managed AI/media settings or the runtime's auth setup. On 2026.9.8 choose a default under agents.defaults.mediaModels.image.primary; on 2026.7 use the older imageGenerationModel.primary under agents.defaults. Check the runtime schema first and do not write both. Use Update instructions to get Images version 1.0.1 for an untouched bundled copy; review customized instructions before choosing Replace with catalog. See docs/skills.md for the live check.
- **Fixed in:** `v2.200.0` (the configuration guidance; real provider access remains required).
- **Code:** `src/openclaw/skills.ts`; `src/orchestrator/skills/skillTrials.ts`; `src/orchestrator/skills/skillsStatus.ts`; `test/curatedSkills.test.ts`; `docs/skills.md`

### Claude refuses a diagram or SVG because no image provider is configured
- **Symptom:** an agent offers only an image brief or asks for a provider key when asked for a chart, diagram or SVG artwork it could write as code.
- **Check:** distinguish the requested code-created visual from a model-generated photograph or painting. Inspect whether the agent's bundled Images instructions predate version 1.0.1.
- **Cause:** the old instructions directed all image creation to image_generate, without a separate code/file route (HB-1617).
- **Fix:** update the Images instructions, reviewing any customized copy first. Ask the agent to save a static SVG and provide its location; open it through Files → Open in a tab. The Files pane shows SVG/HTML source. PNG can preview directly. Interactive HTML scripts are blocked in the file viewer, so prefer static SVG or a PNG/PDF rendered with tools the agent actually has. This route needs no image-provider key.
- **Fixed in:** `v2.200.0` (bundled Images instructions 1.0.1).
- **Code:** `src/openclaw/skills.ts`; `src/orchestrator/files/agentFiles.ts` — `inlineType`; `test/curatedSkills.test.ts`; `docs/skills.md`
