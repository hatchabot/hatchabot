import { defaultLabel, notKeptNote, notPlainWords, type SnapshotReason } from '../files/snapshots.js';

/** A list of names an event holds, as strings. */
const namesIn = (v: unknown): string[] | undefined => Array.isArray(v) ? v.map(String) : undefined;

/** A setup or a rebuild refused before it made the agent's volume (HB-1733, HB-1739): why, by its `why`. */
function heldLabel(what: 'setup' | 'rebuild', why: unknown): string {
  if (why === 'volume') return `${what} refused: its volume is not on Hatchabot's Docker, so a ${what} would make an empty one under its name there (its reason says how to go on)`;
  if (why === 'unanswered') return `${what} refused: Hatchabot's Docker did not answer whether its volume is there, so nothing was made (its reason says how to go on)`;
  return `${what} refused: Hatchabot's Docker has none of this machine's agents, so a ${what} would make an empty volume under its name there (its reason says how to go on)`;
}

/**
 * The agent's event trail (store.recordEvent, the `trace` in routes) in plain
 * words: what a step means to the person watching a card say REBUILDING.
 * Unknown events fall back to their name, so nothing is ever hidden.
 */
const LABELS: Record<string, string | ((d: Record<string, unknown>) => string)> = {
  'capability.missing': (d) => String(d.piece),
  'capability.fixed': (d) => `Cleared alert: ${d.piece}`,
  'runtime.seeding': (d) => d.migrating
    ? 'writing its settings and running OpenClaw\'s upgrade migrations (minutes on an agent with a long history)'
    : 'writing its settings into the volume',
  'runtime.provisioned': 'container created',
  'runtime.setup_warning': (d) => `optional setup step failed: ${String(d.step ?? 'setup')}; setup continued`,
  'runtime.started': 'container started, waiting for the gateway',
  'runtime.healthy': 'gateway answered',
  'runtime.syncing': 'syncing data folders, connections and skills',
  'datasource.git_synced': (d) => `data folder synced: ${String(d.mountName ?? '')}`.trim(),
  'installdocs.synced': 'install notes synced',
  'installdocs.agentsmd_cleaned': 'old install notes removed from AGENTS.md',
  'installdocs.toolsmd_cleaned': 'install notes moved from TOOLS.md to AGENTS.md',
  'agentsmd.synced': 'AGENTS.md synced',
  'connection.sync_failed': (d) => `a connection did not sync: ${String(d.error ?? '')}`.trim(),
  'runtime.settling': 'waiting for its skills to settle',
  'browser.switched': (d) => d.on ? 'its browser switched on — rebuilding to give it one' : 'its browser switched off',
  'skills.selected': 'curated skill selection saved — applies on rebuild or next start',
  'skills.file_changed': 'skill instructions changed — start a new conversation',
  'skills.practiced': 'skill practice task finished — external services were not tested',
  'voice.setup': (d) => d.status === 'configured'
    ? 'Talk is configured — a call has not been tested'
    : 'Talk is linked to this agent — recheck its voice settings',
  'browser.rebuild_pending': 'its browser switch is saved — a rebuild already under way may not apply it; rebuild once it is done',
  'browser.started': 'its browser started',
  'browser.removed': 'its browser removed',
  'browser.start_failed': (d) => `its browser did not start: ${String(d.error ?? '')}`.trim(),
  'browser.panel_opened': 'its sign-in panel opened',
  'browser.panel_closed': (d) => `its sign-in panel closed${d.why === 'idle' ? ' after ten minutes idle' : d.why === 'gone' ? ': its browser went' : ''}`,
  'browser.logins_kept': 'its browser keeps its logins now',
  'browser.logins_forgotten': (d) => d.why === 'switched off' ? 'its browser keeps no logins now: the ones it kept are forgotten' : 'its browser\'s logins forgotten',
  'browser.logins_removed': (d) => `the logins its browser kept deleted from the machine (${String(d.why ?? 'not kept')})`,
  'browser.profile_large': (d) => `the logins its browser keeps take ${String(d.mb ?? '?')} MB`,
  'host.image_copy_started': 'copying the runtime image to a runner',
  'host.image_copied': (d) => `runtime image copied to a runner (${(Number(d.bytes ?? 0) / 1e9).toFixed(1)} GB)`,
  'host.image_copy_failed': (d) => `copying the runtime image to a runner failed: ${String(d.error ?? '')}`.trim(),
  'agent.left_behind': (d) => `an agent was deleted without its machine, which is gone — ${String(d.leftThere ?? '')}`,
  'host.removed': (d) => d.leftThere ? `runner removed — ${String(d.leftThere)}` : 'runner removed, and what Hatchabot ran there with it',
  'embedder.removed': (d) => d.leftThere ? `a runner's memory search service forgotten here; still on that machine (${String(d.leftThere)})`
    : d.onMachine === false ? 'a runner\'s memory search service forgotten here (that machine was not touched)' : 'a runner\'s memory search service removed',
  'embed.keys_sync_failed': (d) => `memory search keys not updated on a machine: ${String(d.error ?? '')}`.trim(),
  'move.embed_keys_failed': (d) => `memory search keys not put back after the move failed: ${String(d.error ?? '')}`.trim(),
  'runtime.ready': (d) => d.settled === false ? 'skills did not settle in time — carrying on' : 'skills settled',
  'memory.reindex': (d) => d.why === 'index incomplete'
    ? 'rebuilding the memory index — it came up partial (minutes on a big memory)'
    : `re-indexing memory on ${d.engine === 'shared' ? 'the shared engine' : 'its own engine'} (minutes on a big memory)`,
  'memory.reindex_retry': 'memory index failed once — trying again in 15 s',
  'memory.reindexed': 'memory index ready',
  'memory.reindex_failed': (d) => `memory index failed: ${String(d.error ?? '')}`.trim(),
  'memory.reindex_not_ready': 'memory search not answering after the index',
  'runtime.rebuilt': 'rebuild finished — running',
  'runtime.self_restarted': (d) => {
    const code = typeof d.exitCode === 'number' ? d.exitCode : undefined;
    const why = code === 137 ? 'killed for memory (exit 137)' : code === 0 ? 'quit cleanly (exit 0) without saying why' : code !== undefined ? `exit ${code}` : 'exit unknown';
    return `its OpenClaw process quit on its own — ${why} — and Docker started it again (time ${d.count ?? '?'} since the last rebuild)`;
  },
  'rebuild.failed': (d) => `rebuild failed: ${String(d.reason ?? d.error ?? '')}`.trim(),
  'rebuild.abandoned': 'rebuild abandoned (the agent is being deleted)',
  'rebuild.owed': 'a change is waiting: applied when it next starts',
  'rebuild.on_wake': (d) => `rebuilt on waking, to apply a change that was waiting: ${String(d.why ?? '')}`.trim(),
  'rebuild.auto': (d) => (d.level === 'age' && Array.isArray(d.reasons) && d.reasons[0] ? `rebuilt by the machine on its own: ${String(d.reasons[0])}` : 'rebuilt by the machine on its own'),
  'provision.failed': (d) => `setup failed: ${String(d.reason ?? d.error ?? '')}`.trim(),
  'provision.held': (d) => heldLabel('setup', d.why),
  'setup.purge_marked': 'marked at the start as a first setup that failed, its volume purged: its Retry sets it up again',
  'rebuild.held': (d) => heldLabel('rebuild', d.why),
  'embed.baked_instead': (d) => `built on its own memory engine — ${String(d.why ?? '')}`,
  'embed.forced_shared': 'its image has no memory engine: using the shared service',
  'embed.engineless_refused': 'its image has no memory engine and the shared service is unavailable',
  'embed.mode': 'memory search engine switched',
  'memory.peaks_cleared': 'memory peak and cap-hit readings cleared',
  'runtime.swap_reasserted': (d) => `memory and swap limits applied again: ${Array.isArray(d.reasons) ? (d.reasons as string[]).join(', ') : 'they had drifted'}${d.cause ? ` (${String(d.cause)})` : ''}`,
  'runtime.swap_reassert_failed': (d) => `memory and swap limits drifted and could not be applied again: ${Array.isArray(d.reasons) ? (d.reasons as string[]).join(', ') : ''}`,
  'memory.swap_set': (d) => `swap allowance ${d.swap === 'default' ? 'back to the default' : d.swap === 'class' ? 'set by its class' : 'set'}: ${String(d.effective ?? '')}${d.withheld ? ` — not given: this host has no compressed swap (${String(d.withheld)})` : d.live ? ' — applied to the container' : ''}`,
  'memory.swap_host': (d) => d.compressed ? `its host compresses swap now (${String(d.kind)}): its swap allowance is given` : `its host has no compressed swap now (${String(d.kind)}): it runs without swap`,
  'memory.cap_set': (d) => `memory cap ${d.cap === 'default' ? 'back to the default' : d.cap === 'class' ? 'set by its class' : 'set'}: ${String(d.effective ?? '')}${d.live ? ' — applied to the running container' : ''}`,
  'memory.limits_kept': (d) => `${d.when ? `${String(d.when)}, but ` : ''}its container kept its old memory limits${d.why ? ` (${String(d.why)})` : ''} — a rebuild applies the new ones`,
  'class.detached': (d) => `left its class ${d.after ? String(d.after) : 'once the class change under way was done'}: it runs a model, source or image the class does not`,
  'class.detach_failed': (d) => `could not take it out of its class after the class change${d.why ? ` (${String(d.why)})` : ''}`,
  'memory.budget_told': (d) => `its memory budget in AGENTS.md now says ${String(d.cap ?? 'its cap')}`,
  'memory.budget_not_told': (d) => `its new memory budget was not written to AGENTS.md${d.why === 'busy' ? ' (it stayed busy)' : d.why ? ` (${String(d.why)})` : ''} — a rebuild writes it`,
  'snapshot.captured': 'memory files snapshotted',
  'snapshot.unchanged': 'memory files unchanged since the last snapshot, so no new one',
  'snapshot.left_out': (d) => `a snapshot left out what it could not read: ${notKeptNote({ leftOut: namesIn(d.leftOut), folders: namesIn(d.folders), others: namesIn(d.others) }) || 'a core file was a link, not kept'}`,
  'snapshot.moved_aside': (d) => `${String(d.name ?? 'a core file')} was a folder: a restore moved it aside to ${String(d.to ?? 'a dated name')}, not deleted`,
  // Not "the change went ahead": an adopt is judged again after it, and may be refused then.
  'snapshot.auto_failed': (d) => `the snapshot ${typeof d.reason === 'string' && d.reason.startsWith('pre-') ? defaultLabel(d.reason as SnapshotReason) : 'before the change'} could not be taken`,
  'memory.checkpointed': 'conversation written to memory',
  'channel.dm_policy': 'chat access policy applied',
  'channel.rechecked': (d) => `${String(d.kind ?? 'channel')} checked again with the platform${Number(d.warnings) ? ` — ${d.warnings} thing${d.warnings === 1 ? '' : 's'} to fix` : ' — all good'}`,
  'channel.attached': (d) => `${String(d.kind ?? 'a channel')} connected`,
  'channel.renamed': (d) => d.ok
    ? `${String(d.kind ?? 'telegram')} bot renamed to “${String(d.name ?? '')}”`
    : `${String(d.kind ?? 'telegram')} bot rename refused${d.note || d.error ? ` — ${String(d.note ?? d.error)}` : ''}`,
  'channel.detached': (d) => `${String(d.kind ?? 'a channel')} removed${Number(d.told) ? ` — ${d.told} told` : ''}`,
  'channel.swapped': (d) => `${String(d.kind ?? 'telegram')} bot changed: ${String(d.from ?? '?')} → ${String(d.to ?? '?')}${Number(d.told) ? ` — ${d.told} told where to find it` : ''}`,
  'channel.park_failed': (d) => `${String(d.kind ?? 'discord')} bot could not be parked`,
  'channel.spare_left': (d) => `its ${String(d.kind ?? 'discord')} bot is also parked as someone else's spare: that spare was left in the pool as it was`,
  'channel.recycle_failed': 'the bot could not be parked in the pool; its token was discarded',
  'channel.allowlist_scrubbed': (d) => `${String(d.kind ?? 'channel')}: everyone it had admitted was forgotten${Number(d.removed) ? ` (${d.removed})` : ''}`,
  'channel.allowlist_scrub_failed': (d) => `${String(d.kind ?? 'channel')}: its old approvals could not be cleared — the rebuild writes the list afresh`,
  'channel.farewell': (d) => `${String(d.kind ?? 'channel')}: ${Number(d.told) || 0} people told it no longer answers there`,
  'channel.reassigned_marked': (d) => `${String(d.kind ?? 'discord')}: ${Number(d.told) || 0} people told this bot now serves this agent`,
  'members.announced': (d) => `${Number(d.sent) || 0} of ${Number(d.of) || 0} people told on ${String(d.kind ?? 'telegram')}`,
  'agent.allow_knocks': (d) => (d.on ? 'anyone may knock now' : 'invite only now'),
  'agent.knock_door_opened': (d) => `its door was opened where it runs, as "Anyone can knock" is on: it had stayed shut${d.kind && d.kind !== 'telegram' ? ` on ${String(d.kind)}` : ''} (the setting was turned on while it was stopped, or an earlier write did not land)`,
  // Whatever held it (a rebuild, a start, a wake, a move), the door was written once it was free (HB-1156).
  'agent.knock_door_failed': (d) => `anyone may knock, but its ${({ telegram: 'Telegram bot', discord: 'Discord bot', slack: 'Slack app' } as Record<string, string>)[String(d.kind)] ?? 'chat app'} did not take the change once the agent was free again${d.why ? ` (${String(d.why)})` : ''} — new people are turned away there until you Rebuild it`,
  'agent.hibernated': (d) => `asleep — ${String(d.why ?? 'idle')}; it wakes on a message`,
  'agent.woken': (d) => `woke up: ${String(d.why ?? '')}`.trim(),
  'hibernate.failed': (d) => `could not put it to sleep: ${String(d.error ?? '')}`.trim(),
  'hibernate.wake_failed': (d) => `could not wake it: ${String(d.error ?? '')}`.trim(),
  'image.repinned': (d) => `the move did not happen, so it keeps its image ${String(d.image ?? '')}`.trim(),
  'channel.handover_cut_off': () => 'a change of its chat bot was cut off by a restart of Hatchabot, and it is stopped: look at its chat apps, repeat the change if it did not go through, then press Start',
  'channel.stop_failed': (d) => `could not stop it before handing its bot on, so the bot was not put back in the pool: ${String(d.error ?? '')}`,
  'claim.seat_gone': () => 'the invitation was withdrawn before they wrote, so the door closed again',
  'channel.unlink_scrub_failed': (d) => `could not take the unlinked ${String(d.kind ?? '')} account out of its allowlist; it may still be let in until its next rebuild`,
  'rebuild.skipped': (d) => `a queued rebuild was called off: ${String(d.why ?? '')}`,
  'hibernate.wake_abandoned': (d) => `could not wake it ${String(d.attempts ?? '')} times in a row, so it is just stopped now — press Start to try again: ${String(d.error ?? '')}`.trim(),
  'datasource.key_left': (d) => d.where === 'secret store'
    ? 'could not delete a removed source\'s deploy key from the secret store — tried again at its next start, wake or rebuild'
    : `could not remove the deploy key of ${String(d.name ?? 'a git source')} from its volume — tried again at its next start, wake or rebuild`,
  'datasource.key_removed': (d) => `removed the deploy key of ${String(d.name ?? 'a removed source')} from its volume`,
  'google.client_secret_changed': (d) => `saved a new secret for the Google OAuth client: going to ${String(d.pushing ?? 0)} running agent(s), ${String(d.waiting ?? 0)} waiting for their next start`,
  'google.client_replaced': (d) => `saved a different Google OAuth client: ${String(d.reconnect ?? '')} connection(s) must be connected again`,
  'google.client_remove_failed': (d) => `could not remove the Google OAuth client from the secret store: ${String(d.error ?? '')}`.trim(),
  'machine.default_set': (d) => `set a machine default: ${String(d.key ?? '')} = ${String(d.value ?? '')}${d.applied ? ` (applied to ${String(d.applied)})` : ''}`,
  'files.cap_backfilled': (d) => d.ok ? `set its ${String(d.kind ?? '')} file limit (it had none)` : `could not set its ${String(d.kind ?? '')} file limit (it had none)`,
  'files.cap_failed': (d) => `could not set its ${String(d.kind ?? '')} file limit: ${String(d.error ?? '')}`.trim(),
  'hibernate.token_refused': 'Telegram refused its bot token, so a message cannot wake it — check the bot under Settings',
  'runtime.pins_cleared': (d) => `${Array.isArray(d.sessions) ? d.sessions.length : 'some'} of its conversations were still pinned to the old ${String(d.runtime ?? '')} runtime; now on the configured one`,
  'runtime.pin_check_skipped': 'its config could not be read, so no conversation pin was cleared (looked at again at its next start)',
  'runtime.pin_failed': (d) => `could not clear a stale runtime pin${d.session ? ` on ${String(d.session)}` : ''}: ${String(d.error ?? '')}`.trim(),
  'channel.rooms': (d) => `${String(d.kind ?? 'channel')} group chats: ${d.mode === 'room' ? 'one room' : 'off'}`,
  'channel.skipped': 'a messaging channel was skipped (not on this image)',
  'channel.setup_required': 'waiting for a bot token',
  'telegram.skipped': (d) => d.auto
    ? 'no Telegram bot was free, so it carried on without one (web app only) — attach a bot from its settings'
    : 'continuing without Telegram',
  'console.pending_unreadable': (d) => `could not read which browsers are waiting for approval: ${String(d.error ?? 'OpenClaw did not answer.')}`,
  'console.device_approved': (d) => {
    const approved = Number(d.approved) || 0, failed = Number(d.failed) || 0;
    const devices = (n: number) => (n === 1 ? 'console device' : `${n} console devices`);
    if (!failed) return approved > 1 ? `${devices(approved)} approved` : 'console device approved';
    // Each one that could not be, counted (HB-1134 review).
    const refused = approved ? `${devices(approved)} approved; ${failed} more` : failed === 1 ? 'a console device' : devices(failed);
    return `${refused} could not be approved: ${String(d.error ?? '')}`.trim();
  },
  'owner.ask': 'a message from its owner',
  'webchat.turn': 'a message on the web chat',
  'webchat.failed': 'a web chat message got no answer',
  'webchat.needs_rebuild': 'web chat refused a guest: rebuild it to turn on guest rights',
  'console.guest_opened': 'a web chat guest opened its chat (the OpenClaw console, their own conversations)',
  'console.guest_refused': 'a web chat guest was refused part of the console (owner only)',
  'console.socket_closed': 'an open console was closed: what let it in had ended (signed out, idle, second factor changed, access taken away)',
  'console.names_synced': 'the people who may use its console were brought up to date on its gateway',
  'console.owner_role': "its owner was given the owner role on its console",
  'console.unavailable': 'its console could not be opened with names (see the reason)',
  'invite.approval_failed': (d) => `The invitation could not finish approving a chat account. ${String(d.detail ?? '')}`.trim(),
  'invite.web_chat': 'a web chat invite was made',
  'invite.handle_unchecked': 'a join could not ask Telegram whose handle a known member has: their first message is checked instead',
  'invite.waiting_unread': 'a join to a sleeping agent could not learn from Telegram everyone who had written to its bot (no answer, or more waiting than one look shows): its window lets in the first message, as before',
  'invite.knock_window_failed': (d) => `an invite's half hour for a knock did not open: the door ${d.result === 'failed' ? 'could not be written' : 'has no such app in its container'}`,
  'agent.exported': 'exported',
  'bot.not_parked': (d) => d.why === 'held'
    ? "its bot was not parked in the pool, nor freed for the next agent: Hatchabot held the agent while its Docker had none of this machine's agents, so its container may still answer on that bot from the other Docker"
    : d.why === 'machine gone' ? 'its bot was not parked in the pool, nor freed for the next agent: its container is still on a machine that is gone, and would answer on that bot if it came back'
    : 'its bot was left to the downloaded copy: not parked in the pool, nor freed for the next agent',
  'bot.kept_for_restore': (d) => `its ${d.kind === 'slack' ? 'Slack app' : 'Discord bot'} was kept for its restore alone, and nobody was told it no longer answers there: ${d.why === 'held' ? "Hatchabot held the agent while its Docker had none of this machine's agents, so its container may still answer on it from the other Docker" : 'a downloaded copy may answer on it'}`,
  'bot.retire_failed': (d) => `its bot ${d.accountId ? `@${String(d.accountId)} ` : ''}could not be taken out of the pool, so it stays held: ${String(d.error ?? '')}`.trim(),
  'import.folders_not_here': (d) => `imported without ${Array.isArray(d.folders) ? d.folders.length : 'its'} folder(s) this machine does not have`,
  'import.folder_to_confirm': (d) => `its copy asked for the folder ${String(d.path ?? '')} of this machine (${d.access === 'rw' ? 'read and write' : 'read-only'}): it was not given; add it on its Data tab if it should have it`,
  'import.google_to_attach': (d) => `came with the use of ${Array.isArray(d.accounts) ? d.accounts.length : 'a'} Google account(s): attach on its Data tab the ones it should keep`,
  'restore.app_unread': 'restored, but which App its volume holds could not be read: Update or Install the App again if it has one',
  'import.repos_refused': (d) => `imported without ${Array.isArray(d.names) ? d.names.length : 'its'} repo(s) whose folder name or address is not allowed`,
  'import.parts_dropped': (d) => `imported without its ${Array.isArray(d.parts) ? d.parts.map((p) => ({ setup: 'setup fields', switches: 'switches', app: 'app record' } as Record<string, string>)[String(p)] ?? String(p)).join(', ') : 'unreadable parts'}: they did not pass their checks`,
  'data_source.left_out': (d) => `built without its shared folder ${String(d.names ?? '')}, which was not on this machine. Put it back where it was (or plug in the drive it is on), then Rebuild`,
  'data_source.checked': (d) => `data source tested: ${d.ok ? 'reachable' : `not reachable${d.reason ? ` (${String(d.reason)})` : ''}`}`,
  'agent.archiving': (d) => d.checkpoint ? 'archiving — saving its conversation to memory first' : 'archiving',
  'agent.archived': 'archived',
  'archive.undone': 'an archive cut off by a restart was undone — it is as it was',
  'archive.not_stopped': 'an archive cut off by a restart could not confirm it was stopped, so it was held, not finished',
  'ops.created': 'the manager was created',
  // ---- the rest of the trail (review 2026-09-25: every emitted event has words) ----
  'a2a.consult': (d) => `asked ${String(d.peer ?? d.target ?? 'another agent')}`,
  'a2a.consulted': (d) => `answered ${String(d.from ?? d.peer ?? 'another agent')}`,
  // `carried` counts the ones changed in the old workspace too (their copies are there), said apart (HB-1200).
  'adopt.deferred_done': (d) => {
    const changed = Number(d.changed) > 0 ? Number(d.changed) : 0;
    const outcome = d.pathsPartial ? "the adopted workspace's paths came over only in part; scheduled tasks were processed"
      : "the adopted workspace's paths and tasks were brought over once it was running";
    return `${outcome} (${Math.max(0, Number(d.carried ?? 0) - changed)} of ${Number(d.total ?? 0)} tasks${changed ? `; ${changed} changed in the old workspace since ${changed > 1 ? 'they were' : 'it was'} carried — not brought` : ''})`;
  },
  'adopt.deferred_waiting': 'the adopted tasks wait for the agent\'s gateway to answer; it is tried again within the hour, for a day',
  'adopt.deferred_failed': (d) => typeof d.message === 'string' ? d.message : `${Number(d.failed ?? 0)} of ${Number(d.total ?? 0)} adopted tasks could not be brought over${d.notReady ? ' (the gateway did not answer for a day)' : ''}`,
  'adopt.import_failed': (d) => `adopting the workspace failed: ${String(d.error ?? '')}`.trim(),
  'adopt.path_rewrite_error': 'a task path could not be rewritten for the container',
  'adopt.path_rewrite_failed': 'a task path could not be rewritten for the container',
  'adopt.path_rewrite_skipped': (d) => d.path ? `Workspace paths left unchanged in ${d.path} (${d.reason})` : 'task paths left as they were',
  'adopt.repoint_busy': 'workspace re-point waits — the agent is busy; it runs on a later pass',
  'adopt.repoint_failed': (d) => `workspace re-point failed${d.error ? `: ${String(d.error)}` : ''}; it is tried again within the hour`,
  'agent.adopted_workspace': 'workspace adopted',
  'agent.clone_failed': 'clone failed and was undone',
  'agent.clone_env_skipped': (d) => `cloned without the credentials that could not be read: ${String(d.names ?? '')}`,
  'agent.clone_model_skipped': (d) => `cloned on its AI source's usual model: ${String(d.model ?? 'its own model')} is not one this source offers`,
  'agent.derived': (d) => `derived from ${String(d.masterName ?? d.master ?? 'its master')}`,
  'agent.imported': 'imported',
  // The event carries `to` (a host id) and, since v2.154.0, `toName`; this
  // read `toHost`, which nothing sends, so it always said "another host".
  'agent.moved': (d) => `moved to ${String(d.toName ?? d.toHost ?? 'another host')}`,
  'move.leftover': 'a copy that never started may be left on the other machine',
  'move.not_undone': 'the move could not be undone, and nothing was deleted',
  // Durable operations (operations.ts): a move or an import, step by step.
  'op.started': (d) => `${String(d.label ?? 'an operation')} started`,
  'op.step': (d) => `${String(d.label ?? d.step ?? 'a step')}${d.n ? ` (step ${String(d.n)} of ${String(d.of)})` : ''}`,
  'op.done': (d) => String(d.outcome ?? 'done'),
  'op.failed': (d) => `failed: ${String(d.outcome ?? '')}`.trim(),
  'op.rolled_back': (d) => `undone: ${String(d.outcome ?? '')}`.trim(),
  'op.held': (d) => `waiting for your choice: ${String(d.outcome ?? '')}`.trim(),
  'op.interrupted': 'interrupted by a restart — being put right',
  'op.recover': (d) => `you chose "${String(d.action ?? '')}"`,
  'op.resume_failed': (d) => `putting it right after a restart failed: ${String(d.error ?? '')}`.trim(),
  'op.start_failed': (d) => `it could not be started after the operation: ${String(d.error ?? '')}`.trim(),
  'agent.restored': 'restored from a backup',
  'agentsmd.sync_error': 'AGENTS.md did not sync',
  'agentsmd.sync_failed': 'AGENTS.md did not sync',
  'agentsmd.sync_raced': 'AGENTS.md changed while it was being synced — read again',
  // An AGENTS.md that is not a plain file of its own (HB-2061), or too large (HB-2162), is left as it is.
  'agentsmd.sync_skipped': (d) => {
    const { what, fix } = notPlainWords('AGENTS.md', d.kind);
    // The budget's sync runs at every start and wake, and once at Hatchabot's start, not only for a new cap.
    const left = d.heading === '## Memory budget' ? 'its memory budget could not be checked or written there'
      : 'the sections it keeps there (data sources, memory, operator, Google accounts, peers) were not brought up to date';
    return `AGENTS.md is ${what}, which Hatchabot does not read, so ${left}, and nothing of it was changed — ${fix}, then rebuild the agent`;
  },
  'installdocs.skipped': (d) => {
    const { what, fix } = notPlainWords('TOOLS.md', d.kind);
    return `TOOLS.md is ${what}, which Hatchabot does not read, so any old install notes in it were left as they are — ${fix}`;
  },
  'agentsmd.sync_unsure': 'its memory budget was not written into AGENTS.md: a code fence above "Memory budget" does not close the way it opens. Close that fence (the same backticks on a line of their own)',
  'runner_key.public_unchecked': (d) => `the runner key's public half (${String(d.key ?? 'the .pub file')}) was used without checking it against the key: ${String(d.error || 'ssh-keygen did not answer').trim()}`,
  'app.public_url_written': (d) => `links now use ${String(d.url ?? 'the new address')}`,
  'archive.recycle_failed': 'its bot could not go back to the pool; the token was discarded',
  'auth.family_accounts_on': 'family accounts turned on',
  // Whether a request from this machine's loopback is someone at the machine waits for Docker to say (HB-1720).
  'signin.loopback_waiting': (d) => d.holding
    ? "Hatchabot waits for Docker to answer before it starts: sign-in is off, and until Docker says what it is, an agent on this machine's loopback could pass for the owner"
    : "Docker has not answered: until it does, nobody on this machine's loopback counts as being on the machine (the first account asks for the setup code)",
  'signin.loopback_known': (d) => d.remote
    ? `Docker answered${d.rootless ? ' (rootless)' : d.desktop ? ' (Docker Desktop)' : ''}: its agents reach this machine's loopback, so nobody there counts as being on the machine`
    : "Docker answered (neither rootless nor Docker Desktop): this machine's loopback counts as being on the machine",
  'signin.loopback_read_failed': "asking Docker what it is failed: nobody on this machine's loopback counts as being on the machine",
  // The Docker the start judged is the one every later docker call goes to (HB-1724), and later starts stay on it (HB-1732).
  'docker.context_pinned': (d) => `every docker call goes to the Docker context "${String(d.context ?? '')}", ${d.recorded ? `the one its last start wrote down${d.unchecked ? ` (the docker client did not say whether it still has it: ${String(d.unchecked)})` : ''}` : `the one current ${d.late ? 'when Docker was next asked what it is' : 'at the start'}`}; its commands and the nightly backup go there too, and later starts stay on it until DOCKER_CONTEXT in .env names another`,
  'docker.context_unpinned': "the docker client named no current context, so docker calls follow whichever one is current when each is made (opening Docker Desktop on Linux can move them): it is asked again with each read of what Docker is, until Docker has answered",
  'docker.context_record_withheld': (d) => `the Docker on the context "${String(d.context ?? '')}" this start went to has none of the ${String(d.agents ?? '')} agents of this machine the database names, neither container nor volume, so it is not written down: this run goes there, and the next start looks again. Hatchabot holds the agents until their Docker is the one it runs on: set DOCKER_CONTEXT=<the context that has them> in .env and restart Hatchabot (hatchabot doctor helps find it)`,
  'docker.context_kept': (d) => `Hatchabot stays on the Docker context "${String(d.context ?? '')}" its last start wrote down, while the docker CLI's current context is "${String(d.current ?? '')}": to move Hatchabot there, set DOCKER_CONTEXT=${String(d.current ?? '')} in .env and restart it (its agents' containers and volumes stay where they were made; hatchabot doctor says whether volumes by their names are on "${String(d.context ?? '')}")`,
  'docker.context_record_unusable': (d) => `${d.context ? `the record of the Docker context its last start wrote down names "${String(d.context)}", which` : 'the record of the Docker context its last start wrote down'} cannot be used (${String(d.error ?? '')}): this start goes to the docker CLI's current context instead, and writes it down in its place`,
  // A context gone for now, perhaps back later (a Docker app not started yet): this run only (HB-1732 review).
  'docker.context_recorded_missing': (d) => `the Docker context "${String(d.context ?? '')}" its last start wrote down is not in the docker client now (${String(d.error ?? '')}): ${d.late ? 'the calls move' : 'this run goes'} to the docker CLI's current context instead, and the record is kept, so this run goes back to "${String(d.context ?? '')}" once the client has it again and a read on the current one does not answer, and a later start goes back to it; if it is gone for good, set DOCKER_CONTEXT=<the context to use> in .env and restart Hatchabot`,
  'docker.context_unrecorded': (d) => {
    const what = d.error !== undefined
      ? `the Docker context could not be written down for Hatchabot's commands and the nightly backup (${String(d.error)})`
      : 'Hatchabot pinned no Docker context';
    return d.removeError !== undefined
      ? `${what}, and the record an earlier start left (${String(d.record ?? '')}) could not be removed (${String(d.removeError)}): its commands and the nightly backup go to ${d.kept ? `the context "${String(d.kept)}" it names` : 'what it names'}, which may not be the service's, until it is removed by hand or DOCKER_CONTEXT is set in .env`
      : `${what}: its commands and the nightly backup follow the docker CLI's current context, or DOCKER_CONTEXT in .env`;
  },
  'channel.provisioned': (d) => `${String(d.kind ?? 'its bot')} set up`,
  'claim.approve_failed': (d) => `letting someone in failed: ${String(d.error ?? '')}`.trim(),
  'claim.bound': 'its owner linked from the first message',
  'claim.read_failed': 'waiting for a first message: its pairing requests could not be read; trying again',
  'runtime.cpu_limit': (d) => String(d.reason ?? 'Docker CPU limit adjusted.'),
  'runtime.env_left_out': (d) => `built without its variable ${String(d.names ?? '')}: a value with a line break under that name would be a setting of the docker client that builds it, not only the agent's. Put it on one line, or give it another name, under Advanced → Extra credentials`,
  'agent.import_env_left_out': (d) => `imported without its variable ${String(d.names ?? '')}: a value with a line break under that name would be a setting of the docker client that builds it. Add it again on one line, or under another name, under Advanced → Extra credentials`,
  'volume.writers_unlisted': (d) => `before a write to its files, the copies that might still be writing there could not be listed; written anyway: ${String(d.error ?? '')}`.trim(),
  'claim.window_abandoned': (d) => (d.reason === 'open-to-anyone'
    ? 'the first-contact window ended: the agent was down past the hour a window open to anyone may last. Once it is up, open a new one (That\'s me, or Let them in again under Members)'
    : d.reason === 'moved'
      ? 'the first-contact window ended: the agent moved to another machine. Open a new one there (That\'s me, or Let them in again under Members)'
      : 'the first-contact window was given up'),
  'agentsmd.section_unsure': (d) => {
    const h = Array.isArray(d.headings) ? d.headings.map((x) => `"${String(x).replace(/^#+\s*/, '')}"`).join(', ') : 'a section';
    // The line to fix first (third review of HB-0520); an older entry has none.
    if (typeof d.line === 'number') {
      const opened = typeof d.opened === 'number' && d.opened > 0 ? ` opened on line ${d.opened}` : '';
      const fence = typeof d.fence === 'string' ? d.fence : 'the same backticks';
      return `AGENTS.md line ${d.line}: some Markdown readers take it to close the code fence${opened} and others do not, so ${h} was left as it was. Close that fence with ${fence} on a line of its own, then rebuild`;
    }
    return `AGENTS.md: ${h} left as it was, since a code fence above it does not close the way it opens. Close that fence (the same backticks on a line of their own), then rebuild`;
  },
  'claim.upgrade_window_closed': d => String(d.message ?? 'The upgrade closed a first-message window. Open Sharing → Members → Let them in again.'),
  'claim.window_closed': 'the first-contact window closed',
  'claim.window_gone': 'the first-contact window was closed elsewhere while the agent was stopped: nothing left to wait for',
  'claim.window_superseded': 'the first-contact window was reopened meanwhile: the later window owns it',
  'connection.attached': (d) => `connection ${String(d.name ?? d.kind ?? '')} attached`.trim(),
  'connection.detached': (d) => `connection ${String(d.name ?? d.kind ?? '')} detached`.trim(),
  'access.verified': (d) => d.notCheckable ? `what it can reach not checked: ${String(d.notCheckable)}` : 'checked what it can reach',
  'connection.linked': (d) => `${String(d.kind ?? 'a')} account connected`,
  'connection.removed': (d) => `${String(d.kind ?? 'a')} account removed`,
  'connection.revoke_given_up': (d) => `Google never confirmed the revoke of ${d.replaced ? "a reconnected account's earlier token" : "a disconnected account's token"} in ${String(d.tries ?? 'many')} tries over ${String(d.days ?? 7)} days: Hatchabot deleted it, and its access is to be removed by hand in the Google Account${d.told ? ' (the owner was told)' : ''}`,
  'connection.token_ended': (d) => d.alreadyGone
    ? `${d.replaced ? "a reconnected account's earlier token" : "a disconnected account's token"}, left by an earlier try, is now removed: Google had ended it already`
    : `${d.replaced ? "a reconnected account's earlier token" : "a disconnected account's token"}, left by an earlier try, is now ${d.revoked ? 'revoked at Google and ' : ''}removed`,
  'connection.unlinked': (d) => `${String(d.kind ?? 'a')} account disconnected`,
  'context.recover_offered_after_switch': (d) => `Recover context offered: the earlier conversation was not restored after the source switch${d.lost ? ` (${String(d.lost)} messages)` : ''}`,
  'context.reset_after_rebuild': 'started a fresh conversation after the rebuild',
  'cron.created': (d) => `task “${String(d.name ?? '')}” created`,
  'cron.edited': (d) => `task “${String(d.name ?? '')}” changed`,
  'cron.migrate_already_present': (d) => (d.changed ? 'a task was already brought over and has changed in the old workspace since, so it was not brought again' : 'a task was already brought over, so it was not added again'),
  'cron.migrate_error': 'a task could not be brought over',
  'cron.migrate_failed': 'a task could not be brought over',
  'cron.migrate_gateway_not_ready': 'tasks not brought over yet — the gateway was not ready',
  'cron.migrate_skipped': 'tasks left where they were',
  'cron.migrate_unmappable': 'a task could not be mapped to this agent',
  'cron.migrate_unmappable_session': 'a task bound to another agent\'s conversation was not brought over',
  'cron.migrate_unreadable': 'tasks in the old install could not be read',
  'cron.triggers': (d) => `task “${String(d.name ?? d.jobId ?? '')}” run by hand`,
  'datasource.git_sync_error': (d) => `data folder did not sync: ${String(d.mountName ?? d.error ?? '')}`.trim(),
  'datasource.git_sync_failed': (d) => `data folder did not sync: ${String(d.mountName ?? d.error ?? '')}`.trim(),
  'datasource.git_sync_skipped': (d) => `data folder not synced: it was removed meanwhile ${String(d.mountName ?? '')}`.trim(),
  'definition.pushed': (d) => `definition pushed to ${Number(d.count ?? d.to ?? 0) || 'its'} children`,
  'derived.base_packages_dropped': (d) => `derived image ${String(d.name ?? '')} rebuilt without the base packages it was imported with`,
  'derived.remove_failed': 'Docker would not remove the image',
  'embed.default_set': 'default memory search engine set',
  'embed.auto_started': (d) => String(d.by ?? '').startsWith('boot')
    ? 'the memory search service was turned on at start-up (the runtime image has no engine of its own)'
    : 'the memory search service was turned on for this agent',
  'embed.move_all': 'every agent moved to the shared memory search',
  'export.restart_failed': 'did not restart after the export',
  'export.cut_off': (d) => d.started
    ? `started again${d.rebuilding ? ', by the rebuild it was owed' : ''}: a restart cut off its download, and no file was made`
    : d.rebuilding
      ? 'a restart cut off its download, and no file was made: its rebuild starts it'
      : `a restart cut off its download, and it could not be started again: ${String(d.error ?? '')}`.trim(),
  'host.drain_stop_failed': 'an agent would not stop for the drain',
  'image.ensure': 'runtime image checked',
  'image.pulling': (d) => `getting its runtime image onto ${String(d.on ?? 'its machine')} (it is not there yet; this can take several minutes)`,
  'image.rebuilt_from_recipe': 'image rebuilt from its recipe',
  'image.unpinned': 'back on the default image',
  'import.rollback_step_failed': 'a step of the import rollback failed',
  'import.rolled_back': 'import rolled back',
  'installdocs.error': 'install notes did not sync',
  'installdocs.failed': 'install notes did not sync',
  'member.added_known': (d) => `${String(d.displayName ?? d.name ?? 'someone known')} added`,
  'member.invitee_linked': (d) => `${String(d.displayName ?? 'the person invited')} let in, on the seat their invite made: they wrote from another account than the one it named`,
  'member.admitted': (d) => `${String(d.displayName ?? d.name ?? 'someone')} let in`,
  'member.allowlist_granted': 'someone was allowed on the door',
  'member.allowlist_scrubbed': 'old approvals cleared from the door',
  'member.unbound_approval_scrubbed': 'an approval with no seat taken back from the door',
  'member.unbound_approval_scrub_failed': 'an approval with no seat could not be taken back yet: it is tried again at the next start or wake',
  'member.scrub_phase_failed': 'the record of a chat approval to take back could not be updated: the approval is taken back anyway',
  'member.door_reopened': 'the door reopened for a returning member',
  'member.web_chat_joined': 'someone joined to chat on the web',
  'member.web_chat_on': 'web chat turned on for a member',
  'member.web_chat_off': 'web chat turned off for a member',
  'member.web_chat_shared': 'shared with someone on this Hatchabot for web chat',
  'member.known_admitted': (d) => `${String(d.displayName ?? d.name ?? 'someone known')} let straight in`,
  'member.owner_self_claim': 'its owner claimed it',
  'member.revoked': (d) => `${String(d.displayName ?? d.name ?? 'someone')} removed`,
  'member.telegram_linked': 'a member linked their Telegram',
  'member.welcome_failed': 'the welcome message did not send',
  'member.windows_closed': 'the door stopped waiting for a removed member',
  'memory.checkpoint_failed': 'the conversation could not be written to memory',
  'memory.checkpoint_notified': 'told about the memory checkpoint',
  'migrate.bot_not_given_back': 'its shared Telegram bot could not be put back in the pool: it stays with this copy until that is deleted',
  'migrate.done': 'moved to the other server',
  'migrate.exported': 'exported for the move',
  'migrate.landed_despite_error': 'landed on the other server despite an error here',
  'migrate.outcome_unknown': 'the move may or may not have landed on the other server — left stopped here to be safe',
  'migrate.pool_retire_failed': 'its bot could not be retired from the pool here',
  'migrate.preflight_ok': 'the other server is ready for it',
  'migrate.restart_failed': 'did not restart after the failed move',
  'migrate.rolled_back': 'move rolled back',
  'model.live_set_failed': 'the running agent did not take the new model — it applies at the next rebuild',
  'model.volume_gone': 'the new model could not be written: its volume is gone',
  'model.list_set': "its source's model list was written to it: the models it can switch to",
  'model.list_set_failed': "its source's model list could not be written to it — it gets the list at its next rebuild",
  'model.apply_deferred': 'the new model was saved while another change was under way — Hatchabot will retry once the agent is free; a pending rebuild applies it as part of that rebuild',
  // A model an earlier process stored and had still to put on its runtime (lifecycle/modelRuntime.ts, applyOwed).
  'model.after_restart': (d) => {
    const model = d.model ? `${String(d.model)}, ` : '';
    const what = `its model ${model}saved just before Hatchabot restarted,`;
    switch (d.how) {
      case 'live': return `${what} was put on now`;
      case 'staged': return `${what} was written to its stopped runtime now`;
      case 'rebuild': return `${what} comes with the rebuild its source change waits for`;
      case 'none': return `${what} waits: another change is under way on it — it applies with that change, at the next rebuild, or when Hatchabot next starts`;
      case 'refused': return `${what} was not put on${d.why ? `: ${String(d.why)}` : ''}`;
      case 'cut off': return `${what} could not be put on${d.why ? ` (${String(d.why)})` : ''} — tried again when Hatchabot next starts`;
      default: return `${what} was not put on: its runtime did not take it — set it again, or Rebuild it to apply`;
    }
  },
  'model.apply_failed': (d) => `its class's model ${String(d.model ?? '')} did not go on: the rebuild it waited for did not put it on, nor did a try after it — Rebuild it to apply`,
  // Another account changed the default of a source this agent uses, and it could not follow (HB-1577).
  'model.held_on_default_change': (d) => `kept on ${String(d.kept ?? 'its model').replace(/^.*\//, '')}: ${d.why === 'late' ? `it joined its AI source too late to be checked for the source's new default ${String(d.to ?? '').replace(/^.*\//, '')}`
    : d.why === 'recheck' ? `its runtime changed while its AI source's new default ${String(d.to ?? '').replace(/^.*\//, '')} was being checked for it`
    : `its runtime is too old for its AI source's new default ${String(d.to ?? '').replace(/^.*\//, '')}`}`,
  'model.changed': (d) => `model changed: ${String(d.from ?? 'unknown')} → ${String(d.to ?? '')}`,
  'model.guard_proposed': (d) => `Hatchabot suggests switching back to ${String(d.to ?? 'the previous model')}: it did worse on ${String(d.from ?? 'the new one')}`,
  'model.ledger_backfilled': 'earlier model changes recorded in the ledger',
  'model.ledger_backfill_failed': 'earlier model changes could not be recorded',
  'model.ledger_failed': 'a model change could not be recorded in the ledger',
  'model.ledger_eval_failed': 'model-change verdicts could not be worked out',
  'model.guard_failed': 'the model quality guard did not run',
  'model.savings_failed': 'the Right-size saving could not be worked out',
  // The token steward (tokenWatch.ts, compaction.ts).
  'token.incident_opened': (d) => `Hatchabot spotted a loop (${String(d.kind ?? 'loop')}, ${String(d.count ?? '?')} times) — under Alerts`,
  'token.incident_cleared': (d) => `the loop stopped (${String(d.kind ?? 'loop')})`,
  'token.incident_told': (d) => d.told ? 'told the owner about the loop on the manager\'s chat' : 'the loop is under Alerts (no chat to tell)',
  'token.compaction_interrupted': (d) => d.sent ? 'its compaction was cut off by a restart; it may have finished' : 'its compaction was cut off by a restart before it started',
  'token.compaction_started': (d) => d.mode === 'lines' ? 'compacting its conversation (keeping the last lines)' : `compacting its conversation (a summary${d.retryLoop ? ', after its stuck message\'s next retry' : ''})`,
  'token.compaction_done': (d) => d.outcome === 'ok' ? `conversation compacted${d.afterK !== undefined ? ` to ${String(d.afterK)}K tokens` : ''}` : `compaction ${String(d.outcome ?? 'failed')}`,
  // Its instruction files near what OpenClaw puts in every turn (tokenHealth.ts instructionPressure, HB-0518).
  'instructions.near_limit': (d) => typeof d.line === 'string' && d.line ? d.line.charAt(0).toUpperCase() + d.line.slice(1) : 'its instruction files are near what OpenClaw puts in every turn — under Alerts',
  // Recommended (recommendations.ts): a button pressed on an item, and Not now.
  'recommendation.acted': (d) => `done from Recommended (${String(d.route ?? 'a change').replace(/^\w+ \/v1\/(agents\/:id\/)?/, '').replace(/\/:\w+/g, '') || 'a change'})`,
  'recommendation.dismissed': (d) => `a recommendation put away until its cause changes (${String(d.kind ?? 'advice')})`,
  'budget.set': (d) => d.usd ? `monthly budget set to $${d.usd}${d.atLimit === 'pause' ? ', pausing at the limit' : ''}` : 'monthly budget removed',
  'budget.machine_set': (d) => d.usd ? `the machine's monthly budget set to $${d.usd}${d.atLimit === 'pause' ? ', pausing at the limit' : ''}` : "the machine's monthly budget removed",
  'budget.started_by_hand': () => 'started by hand while its budget had it paused — it runs on until the 1st',
  'budget.pause_disowned': () => "stopped by hand while its budget's pause was still open — the end of that pause will not start it",
  'budget.paused': (d) => `paused: ${d.scope === 'machine' ? "the machine's" : 'its'} monthly budget is used up${d.spent ? ` ($${d.spent} of $${d.usd})` : ''}`,
  // 'budget-raised' is logged for a budget raised past the spend, set to warn (or a cheaper model) or removed: each ends the pause (HB-2025 review).
  'budget.resumed': (d) => `started again: ${d.why === 'new-month' ? 'a new month' : 'its budget was raised, or no longer pauses it'}`,
  'budget.resume_called_off': (d) => (d.stopped === false
    ? `its budget's start was called off as ${d.rebuilt ? 'its rebuild ended' : 'it started'} (its budget pause is in force again), but it could not be stopped again: its budget's next check stops it`
    : `its budget's start was called off as ${d.rebuilt ? 'its rebuild ended' : 'it started'}, and it was stopped again: its budget pause is in force again`)
    + (d.hookOutcomeUnknown ? '. The rebuild hook may have taken effect. Check its effects before rebuilding again.' : ''),
  'budget.pause_closed': (d) => `its budget's pause record closed, with no start (it was stopped by hand, or asleep): ${d.why === 'new-month' ? 'a new month' : 'its budget was raised, or no longer pauses it'}`,
  'budget.downgraded': (d) => `moved to ${String(d.to ?? 'a cheaper model').replace(/^.*\//, '')}: its monthly budget is used up (until the 1st)`,
  'budget.model_restored': (d) => `back on its own model: ${d.why === 'new-month' ? 'a new month' : d.why === 'archived' ? 'it was archived' : d.why === 'budget-changed' ? 'its budget was changed' : 'its budget was raised, or no longer moves it to a cheaper model'}`,
  'budget.paused_reply': () => 'told someone who wrote to it that it is paused for its budget',
  'budget.paused_reply_queue_full': () => "100 messages wait for it on Telegram: whoever writes after them gets no paused reply until it is back",
  'budget.step_set': (d) => d.every ? `spending alert: tell the owner every $${d.every}` : 'spending alert removed',
  'budget.machine_step_set': (d) => d.every ? `the machine's spending alert: every $${d.every}` : "the machine's spending alert removed",
  'budget.step_told': (d) => d.told === false
    ? `could not reach the owner about this month's $${d.spent} spend (alerts every $${d.every})`
    : `told the owner it has spent $${d.spent} this month (alerts every $${d.every})`,
  'budget.told': (d) => `told about its budget at ${d.level}%`,
  'token.context_cap_set': (d) => d.tokens ? `context cap set to ${Math.round(Number(d.tokens) / 1000)}K tokens` : 'context cap removed',
  'token.context_cap_applied': (d) => d.tokens ? `context cap written for ${String(d.model ?? 'its model')}` : 'context cap taken out of its settings',
  'token.context_cap_failed': 'its context cap could not be written (it is tried again at the next rebuild)',
  'move.rollback_orphan': 'a copy may be left on the target host',
  'move.rolled_back': 'move rolled back',
  'move.source_cleanup_failed': 'the old copy could not be removed',
  'move.source_restart_failed': 'did not restart on the old host after the failed move',
  'ops.door_unavailable': 'the manager\'s door was not reachable',
  'ops.door_waiting': "the manager's door is waiting for Docker to answer",
  'ops.door_wait_ended': (d) => d.opened
    ? "the manager's door opened once Docker answered"
    : "the manager's door stopped waiting for Docker: Hatchabot stopped",
  'ops.mcp_error': 'a manager tool call failed',
  'ops.key_check_failed': "the door could not check a manager's key, and asked it to try again",
  'ops.peer_refused': 'a peer was refused at the door',
  'ops.peer_unread': 'a peer was asked to try again: the door had not yet read who its doormen are',
  'ops.proxy_busy': 'the door was busy',
  'ops.proxy_refused': 'a request was refused at the door',
  'ops.suggest_asked': 'the manager was asked for suggestions',
  'pairing.denied': 'a request to talk was turned down',
  'pairing.stranger_turned_away': 'a stranger knocked and was turned away',
  'params.applied': 'setup values applied',
  'peer_tools.failed': 'its peer tool did not install',
  'proposal.created': (d) => `proposal “${String(d.title ?? d.name ?? '')}” created`.replace(' “”', ''),
  'proposal.merged': 'proposal merged',
  'proposal.merge_unsettled': (d) => `a proposal${d.from ? ` from ${String(d.from)}` : ''} was put back to waiting while it merged: its text is in, merge it again to settle it`,
  'proposal.merges_reopened': (d) => `${String(d.count ?? '')} proposal merge(s) cut off by a restart put back to wait`.trim(),
  'rebuild.concurrency_set': (d) => `rebuild at once set to ${String(d.value ?? d.concurrency ?? '')}`.trim(),
  'rebuild.on_start': 'rebuilt at start-up',
  'rebuild.max_age_set': (d) => (Number(d.days) > 0 ? `agents are rebuilt on their own every ${String(d.days)} days` : 'agents are no longer rebuilt on their own for their age'),
  'rebuild.policy_set': (d) => `automatic rebuilds: ${String(d.policy ?? d.mode ?? 'changed')}`,
  'backup.drill_schedule_set': (d) => `automatic restore drills: ${String(d.every ?? 'changed')}`,
  'backup.drill_finished': (d) => `restore drill ${d.status === 'ok' ? 'passed' : 'failed'}${d.set ? ` on the ${String(d.set)} backup` : ''}`,
  'rebuild_hook.interrupted': 'the rebuild hook’s outcome is unknown. Recovery skipped the hook. Check its effects before choosing Rebuild again.',
  'rebuild_hook.error': 'its rebuild hook failed',
  'rebuild_hook.failed': 'its rebuild hook failed',
  'rebuild_hook.ran': 'its rebuild hook ran',
  'reconcile.docker_held': (d) => `held: Hatchabot's Docker${d.context ? ` (the docker context "${String(d.context)}")` : ''} has none of this machine's ${String(d.agents ?? '')} agents, neither container nor volume, so they are likely on another Docker. Retry, Start and Rebuild wait, so that no empty volume is made under its name; set DOCKER_CONTEXT=<the context that has them> in .env, then restart Hatchabot`,
  'docker.empty_here': "its owner chose \"Rebuild here, empty\": its next setup or rebuild makes a new, empty volume on Hatchabot's Docker, where it had none",
  'reconcile.volume_held': (d) => `held: its volume is not on Hatchabot's Docker${d.context ? ` (the docker context "${String(d.context)}")` : ''}, while ${String(d.there ?? 'other')} of this machine's agents' volumes are, so a Retry would start it empty. Retry, Start and Rebuild wait until its volume is there; its reason says the move, and "Rebuild here, empty" for one whose data is gone on purpose`,
  'reconcile.hold_kept': (d) => (Array.isArray(d.others)
    ? `still held: its volume is on Hatchabot's Docker now, but a container that is not Hatchabot's (${d.others.map(String).join(', ')}) can still write into it (running, paused or not started yet, mounted read-write), so a copy into it may not have finished; it is let go once that container has stopped (stop it, if it is no copy)`
    : `still held: its volume is on Hatchabot's Docker now, but Docker did not say which containers can write into it, so a copy into it may not have finished; asked again at the next check`),
  'reconcile.docker_released': (d) => d.why === 'not on this machine'
    ? "no longer held: it is not one of this machine's agents now (moved to a runner, or deleted)"
    : 'its volume is on Hatchabot\'s Docker again: no longer held',
  'reconcile.error': 'the state check hit an error',
  'reconcile.host_unreachable': 'its host could not be reached',
  'reconcile.interrupted': 'the state check was interrupted',
  'reconcile.loop_error': 'the state check loop hit an error',
  'reconcile.marked_running': 'found running',
  'reconcile.marked_stopped': 'found stopped',
  'reconcile.runtime_error': 'its container could not be checked',
  'reconcile.runtime_missing': 'its container is gone',
  'reconcile.unhealthy': 'its gateway is not answering',
  'restore.restart_failed': 'did not restart after the restore',
  'restore.volume_busy': 'not restored: an earlier copy may still be writing to its memory',
  'app.unpack': (d) => `app ${String(d.app ?? '')}: copying release ${String(d.sha ?? '')} in`,
  'app.test': (d) => `app ${String(d.app ?? '')}: running its tests on ${String(d.sha ?? '')}`,
  'app.test_failed': (d) => `app ${String(d.app ?? '')}: tests failed on ${String(d.sha ?? '')}; the running version was kept`,
  'app.switched': (d) => `app ${String(d.app ?? '')}: now running ${String(d.sha ?? '')}`,
  'app.restored': (d) => `app ${String(d.app ?? '')}: ${String(d.sha ?? '')} did not finish switching on; ${d.previous ? `back on ${String(d.previous)}` : 'nothing left switched on'}, with its config`,
  'app.restore_failed': (d) => `app ${String(d.app ?? '')}: ${String(d.sha ?? '')} did not finish switching on, and putting ${String(d.previous ?? 'the agent')} back failed`,
  'app.prune_failed': (d) => `app ${String(d.app ?? '')}: old releases could not be cleared (${String(d.error ?? '')})`,
  'app.installed': (d) => `app ${String(d.app ?? '')} installed (${String(d.sha ?? '')})`,
  'app.updated': (d) => `app ${String(d.app ?? '')} updated ${String(d.from ?? '')} → ${String(d.to ?? '')}`,
  'app.rolled_back': (d) => `app ${String(d.app ?? '')} rolled back ${String(d.from ?? '')} → ${String(d.to ?? '')}`,
  'app.pending': (d) => `app ${String(d.app ?? '')} will be installed once it is running`,
  'app.install_failed': (d) => `its app could not be installed: ${String(d.error ?? '')}`,
  'app.removed': (d) => `app ${String(d.app ?? '')} stopped (its scheduled commands removed)`,
  'timezone.set': (d) => `its time zone set to ${String(d.now ?? '')}`,
  'owner.command_owner_set': 'you were set as the agent\'s owner in OpenClaw',
  'cron.retargeted': 'scheduled tasks that reached no one go to a chat it is in again',
  'cron.note_set': (d) => (d.on ? 'you will be told on your phone when a scheduled task runs' : 'no more phone notes when a scheduled task runs'),
  'cron.noted': (d) => `${d.told ? 'told you on your phone' : 'could not tell you on your phone'} that "${String(d.task ?? '')}" ${d.status === 'error' ? 'failed' : 'ran'}`,
  'restore.access_read_failed': "could not read who the backup let in",
  'restore.reapply_partial': 'only its bot and members were put back after the restore; the rest waits for a rebuild',
  'restore.reapply_failed': 'current settings could not be put back after the restore',
  'restore.import_failed': 'the backup could not be written into its volume',
  'restore.rollback_failed': 'the restore could not be rolled back',
  'restore.stop_failed': 'it could not be stopped after a restore that could not be undone',
  'restore.not_stopped': 'a restore could not confirm it was stopped, so its memory was not touched',
  'restore.safety_keep_failed': 'the pre-restore copy could not be saved to disk',
  'restore.left_failed': (d) => `a restore could not be undone; it is stopped and failed${d.kept ? `, its pre-restore copy kept at ${String(d.kept)}` : ''}`,
  'restore.safety_capture_failed': 'the pre-restore safety snapshot failed',
  'search.applied': 'agents were put on the web search in use',
  'search.apply_failed': 'an agent could not be put on the web search in use',
  'search.check_failed': 'the web search check failed',
  'search.switched': 'the fleet moved to another web search',
  'search.test_failed': (d) => (d.why === 'not-brave'
    ? `a test of this agent's web search worked, but through ${d.provider ? String(d.provider) : 'another provider'}, not the Brave it has a key for — Rebuild it to install and load the Brave plugin`
    : d.why === 'turned-away'
      ? "a test of this agent's web search was turned away by DuckDuckGo: it answered with a challenge page, not results"
      : d.why === 'refused' && d.provider === 'duckduckgo'
        ? "a test of this agent's web search was refused by DuckDuckGo (no key is wrong: it takes none)"
        : `a test of this agent's web search failed${d.provider ? ` (${String(d.provider)})` : ''}${d.via === 'gateway' ? ', asked of its running gateway' : ''}`),
  'connection.test_failed': "a test of this agent's Gmail failed",
  'rollback.failed': 'rolling back the failed rebuild did not work',
  'schedule.already_present': 'its tasks were already in place',
  'schedule.applied': 'tasks written',
  'schedule.apply_failed': 'tasks could not be written',
  'schedule.name_taken': (d) => `task “${String(d.name ?? '')}” waits: another task has its name`,
  'schedule.list_failed': 'its tasks could not be read, so new ones wait (tried again at the next start, wake or rebuild)',
  'schedule.retry_failed': 'its waiting tasks could not be tried again just now',
  'schedule.model_review_created': 'its weekly model review was scheduled',
  'schedule.model_review_removed': 'its weekly model review was removed',
  'schedule.model_review_updated': 'its weekly review is now the Weekly token review (token use as well as models)',
  'schedule.model_review_failed': 'its weekly model review could not be scheduled',
  'snapshot.restored': 'memory files restored from a snapshot',
  'snapshot.safety_failed': 'the pre-restore safety snapshot failed',
  'snapshot.restore_partial': (d) => `a snapshot restore stopped partway, at ${String(d.failed ?? '')}`,
  'source.migrated': (d) => `AI source moved to ${String(d.to ?? d.name ?? 'another source')}`,
  'tailscale.serve_enabled': 'HTTPS on the tailnet turned on',
  'transcript.exported': 'conversation exported',
  'transcript.recover_after_switch': 'earlier conversation restored after the source switch',
  'transcript.recover_after_switch_skipped': (d) => `earlier conversation not restored: ${String(d.why ?? 'the rebuild did not put it on its new source')}`,
  'transcript.recover_started': 'restoring an earlier conversation',
  // Recorded with `log?.(…)`, which the drift guard did not read until it did.
  'budget.downgrade_failed': (d) => `its monthly budget is used up, but the move to a cheaper model did not take; it is tried again${d.error ? ` — ${String(d.error)}` : ''}`,
  'channel.named': (d) => d.ok
    ? (d.skipped ? 'its Telegram bot already had its name' : 'its Telegram bot named')
    : `its Telegram bot could not be named; it is tried again${d.error ? ` — ${String(d.error)}` : ''}`,
  'channel.name_abandoned': "its Telegram bot will not be named: Telegram refuses the bot's token (Settings → Messaging → Telegram)",
  'connection.materialize_failed': (d) => `a Google account could not be put into it${d.error ? ` — ${String(d.error)}` : ''}`,
  'connection.materialized': 'a Google account put into it',
  'connection.no_send_failed': (d) => `“no send” could not be put in place for a Google account${d.beforeStart ? ' before it started (its start tries again)' : '; it is tried again'}${d.error ? ` — ${String(d.error)}` : ''}`,
  'connection.no_send_in_place': (d) => `“no send” put in place for a Google account: its mail tool no longer sends from it${d.beforeStart ? ' (before it started)' : ''}`,
  'connection.removed_from_agent': (d) => d.beforeStart
    ? 'a Google account taken out of it before it started (its start takes it out again and confirms it)'
    : d.alreadyGone ? 'a Google account was already gone from it' : 'a Google account taken out of it',
  'connection.remove_failed': (d) => `a Google account could not be taken out of it${d.beforeStart ? ' before it started (its start tries again)' : ''}${d.error ? ` — ${String(d.error)}` : ''}`,
  'embedder.keys_push_failed': "the agents' keys could not be copied to a runner's memory search service; the next change copies them again",
  'embedder.limit_restart': 'the memory search service restarted to take its new memory limit',
  'embedder.memory_restart': 'the memory search service restarted: it held most of its memory while idle',
  'embedder.model_copied': 'the memory search model copied from the runtime image',
  'embedder.model_download': 'downloading the memory search model',
  'embedder.started': 'the memory search service started',
  'embedder.stopped': 'the memory search service stopped',
  'embedder.unhealthy': 'the memory search service did not answer; starting it again',
  'import.image_build': 'building the image the import needs',
  'invite.knock_window': (d) => `an invite's half hour for a knock opened${d.named ? ' for the person it names' : ''}`,
  'member.room_grant_failed': (d) => `${String(d.kind ?? 'group chat')}: someone let in could not be added to its room now; the next rebuild adds them`,
  'member.room_granted': (d) => `${String(d.kind ?? 'group chat')}: someone let in added to its room`,
  'member.grant_skipped': (d) => `${String(d.kind ?? 'chat app')}: someone no longer let in by the time their turn came was not added${d.what === 'rooms' ? ' to its rooms' : ''}`,
  'ops.drift_check_failed': "the managers' lockdown could not be checked this time",
  'ops.lockdown_drift': (d) => `the manager's lockdown was loosened (${String(d.problem ?? 'its tools changed')}): its key is suspended until a rebuild`,
  'ops.lockdown_revoke_failed': "the manager's lockdown was loosened, and its key could not be suspended; tried again next check",
  'ops.note': (d) => d.ok ? 'the manager was told what finished' : `the manager could not be told what finished${d.error ? ` — ${String(d.error)}` : ''}`,
  'ops.note_dropped': (d) => `a note for the manager was dropped: ${d.reason ? String(d.reason) : `${String(d.queued ?? 'too many')} already wait`}`,
  'ops.push': (d) => d.ok
    ? `the manager's message was sent${d.via === 'discord' ? ' on Discord' : ''}`
    : `the manager's message was not sent${d.error ? ` — ${String(d.error)}` : ''}`,
  'pool.farewell': (d) => `the people of its old bot told it no longer answers there: ${Number(d.sent) || 0} told${Number(d.failed) ? `, ${d.failed} not reached` : ''}${d.outOfTime ? ' (out of time)' : ''}`,
  'pool.left_lease_retired': 'the Telegram bot it had left to its copy (or its other Docker) was taken out of the pool, so it leases another, or comes back web-only',
  'pool.left_lease_kept': (d) => `the Telegram bot it had left to its copy (or its other Docker) could not be taken out of the pool: it is kept out of use, and this agent leases another, or comes back web-only${d.error ? ` — ${String(d.error)}` : ''}`,
  'pool.unused_leases_returned': (d) => `returned ${Number(d.count) || 0} unused Telegram pool lease${Number(d.count) === 1 ? '' : 's'} at startup`,
  'pool.unused_leases_unsettled': () => 'could not return unused Telegram pool leases at startup',
  'pool.archived_leases_marked': (d) => `${Number(d.count) || 0} pool bot${Number(d.count) === 1 ? '' : 's'} marked as left to a copy. The next Add or restore takes a different bot`,
  'pool.archived_leases_unmarked': () => 'the pool bots could not be marked as left to their copies. The next start tries again.',
  'pool.dead_spare_skipped': 'a spare bot was passed over: Telegram refuses its token, or this server no longer has it (Settings → Messaging → Telegram shows which)',
  'pool.release_skipped': 'a bot was not put back in the pool: another agent runs on it now',
  'pool.updates_dropped': "a pooled bot's waiting messages were cleared",
  'pool.updates_not_dropped': (d) => `a pooled bot's waiting messages could not be cleared${d.error ? ` — ${String(d.error)}` : ''}`,
  'security.disk_measure_failed': 'its disk use could not be measured for the security check',
  'security.posture_changed': (d) => {
    const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
    return `the security check changed: ${n(d.added)} new, ${n(d.removed)} gone`;
  },
  'template.exported': (d) => {
    const kinds: Array<[unknown, string, string]> = [[d.emails, 'email address', 'email addresses'], [d.phones, 'phone number', 'phone numbers'], [d.tokens, 'key-like value', 'key-like values']];
    const found = kinds.filter(([n]) => Number(n) > 0).map(([n, one, many]) => `${Number(n)} ${Number(n) === 1 ? one : many}`);
    return `exported as a template${found.length ? ` — it holds ${found.join(', ')}` : ''}`;
  },
  'template.imported': 'made from a template',
  'usage.sample_incomplete': (d) => `the usage reading ran out of time: ${String(d.remaining ?? 'some')} agents not read this round`,
  'usage.sample_log_failed': 'its usage could not be read from its log this round',
  'usage.sample_partial': 'part of its usage log could not be read: its last complete reading is kept',
  'usage.sample_refused': (d) => `its usage reading did not hold together (${String(d.field ?? 'a field')}): its last good reading is kept`,
  'usage.spike': (d) => `used ${String(d.tokens ?? 'many')} tokens, against about ${String(d.usual ?? '?')} usually${d.told ? ' — the owner was told' : d.coveredBy ? ' — part of a loop already reported' : ' — the owner could not be told'}`,
};

export function eventLabel(event: string, detail?: Record<string, unknown>): string {
  const l = LABELS[event];
  if (!l) return event;
  return typeof l === 'function' ? l(detail ?? {}) : l;
}

/** Steps that mean "still working" when they are the newest event of a busy agent. */
export const IN_PROGRESS = new Set(['image.pulling', 'runtime.seeding', 'runtime.provisioned', 'runtime.started', 'runtime.healthy', 'runtime.syncing', 'runtime.settling', 'memory.reindex', 'memory.reindex_retry', 'datasource.git_synced', 'installdocs.synced', 'installdocs.agentsmd_cleaned', 'installdocs.toolsmd_cleaned', 'agentsmd.synced', 'runtime.ready']);
