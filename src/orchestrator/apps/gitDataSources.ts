/**
 * An agent's git data sources on its volume: each repo cloned or refreshed at
 * setup, at each rebuild and when it is added, and what a removed one left
 * (its deploy key, its clone) scrubbed until that is confirmed, one change of
 * an agent's repo access at a time. (HB-1620: this was in
 * lifecycle/provision.ts.)
 */
import { createHash } from 'node:crypto';
import { GIT_SYNC_TIMEOUT_MS, buildEndDownloadScript, buildGitRemovalScript, buildGitSyncScript, buildPublicGitSyncScript, gitSyncReason, isPublicGitUrl } from './gitSource.js';
import { keyedLock } from '../../util/queues.js';
import type { Store } from '../../store/store.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { RuntimeProvider } from '../../providers/provider.js';

/**
 * One agent's repo access changes, one at a time: a sync writing a deploy key
 * and a removal scrubbing it. A sync that had read a key went on to write it
 * after the removal had scrubbed it and said so, and nothing was left to
 * retry the scrub (HB-0274).
 */
const gitAccessTurns = keyedLock({ name: 'gitAccessTurns' });

function inGitAccessTurn<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  return gitAccessTurns.run(agentId, fn);
}

/**
 * Clone (or refresh) each git data source inside the running container. Runs on
 * every provision and rebuild, and is idempotent (buildGitSyncScript only clones
 * when the tree is absent). Best-effort: a repo whose deploy key the owner
 * hasn't added yet fails to clone — that's theirs to fix (add the key, rebuild),
 * and it must never fail the whole boot. Errors land in the event log.
 * `only`: that one source (a public repo just added), not every repo again:
 * each add refreshed them all, one after another (HB-1126).
 */
export async function syncGitDataSources(
  deps: { store: Store; secrets: SecretStore; provider: RuntimeProvider },
  agentId: string,
  runtimeRef: string,
  log: (event: string, detail: Record<string, unknown>) => void,
  opts: { only?: string } = {},
): Promise<void> {
  const { store, secrets, provider } = deps;
  const agent = store.getAgent(agentId);
  if (!agent) return;
  for (const d of store.listDataSources(agentId)) {
    if (d.kind !== 'git' || !d.repoUrl) continue;
    if (opts.only !== undefined && d.id !== opts.only) continue;
    const publicRepo = isPublicGitUrl(d.repoUrl);
    const host = /^git@([^:]+):/.exec(d.repoUrl)?.[1];
    if (!publicRepo && (!d.secretRef || !host)) continue;
    try {
      const commit = { name: agent.name, email: `${agent.slug}@hatchabot.local` };
      // In the agent's turn, and only for a source still there once its key
      // is read: one removed meanwhile is the removal's to scrub (HB-0274).
      const res = await inGitAccessTurn(agentId, async () => {
        const script = publicRepo
          ? buildPublicGitSyncScript({ mountName: d.mountName, httpsUrl: d.repoUrl! }, commit)
          : buildGitSyncScript(
              { mountName: d.mountName, sshUrl: d.repoUrl!, host: host! },
              Buffer.from(await secrets.get(d.secretRef!), 'utf8').toString('base64'),
              commit,
            );
        const now = store.getDataSource(agentId, d.id);
        if (!now || now.secretRef !== d.secretRef || now.repoUrl !== d.repoUrl) return undefined;
        // A deploy key rides in the script: over stdin, off every command line (2026-09-30).
        return provider.execShell(runtimeRef, script, { timeoutMs: GIT_SYNC_TIMEOUT_MS, ...(publicRepo ? {} : { secret: true }) });
      });
      if (!res) {
        log('datasource.git_sync_skipped', { agentId, mountName: d.mountName, why: 'removed' });
      } else if (res.code !== 0) {
        // Persist the reason on the source, not just in the audit log — a repo
        // that never cloned (nearly always: its deploy key isn't on the host
        // yet) has to be visible on the card, or it hides among the successes.
        store.setDataSourceSync(agentId, d.id, gitSyncReason(res.stderr, publicRepo ? 'public' : 'deploy-key'));
        log('datasource.git_sync_failed', { agentId, mountName: d.mountName, stderr: res.stderr.slice(0, 300) });
      } else {
        store.setDataSourceSync(agentId, d.id); // success clears any old failure
        log('datasource.git_synced', { agentId, mountName: d.mountName });
      }
    } catch (e) {
      const msg = String((e as Error).message ?? e);
      store.setDataSourceSync(agentId, d.id, msg.slice(0, 300));
      log('datasource.git_sync_error', { agentId, mountName: d.mountName, error: msg });
    }
  }
}

/**
 * Ends the download of a repo that is being removed, if one is under way: it
 * holds the agent's turn for as long as it takes, and the scrub waits for that
 * turn (HB-2103). Where it cannot be ended, the scrub waits.
 */
export async function endRepoDownload(provider: RuntimeProvider, runtimeRef: string, mountName: string): Promise<void> {
  try { await provider.execShell(runtimeRef, buildEndDownloadScript(mountName)); } catch { /* the scrub waits */ }
}

/**
 * Scrub what removed repo sources left behind (store.addDataSourceRemoval):
 * the deploy key's private half in the secret store, and on the volume the
 * key file and the clone's ssh config, which let the agent keep pulling and
 * pushing after "stop sharing" (use-case walk-through, 2026-09-27), and since
 * v2.167.0 the clone itself, public sources' too (HB-0002). Each half
 * is settled only once confirmed; a failure stays recorded for the next
 * start, wake or rebuild (a failed scrub used to be only traced, and the
 * key stayed with nothing to retry it). `running` picks a docker exec over a
 * one-shot on the volume. Returns whether every removal is now done.
 */
export async function scrubRemovedDataSources(
  deps: { store: Store; secrets: SecretStore; provider: RuntimeProvider },
  agentId: string,
  runtimeRef: string | null | undefined,
  running: boolean,
  log: (event: string, detail: Record<string, unknown>) => void = () => {},
  opts: { settle?: boolean } = {},
): Promise<boolean> {
  return inGitAccessTurn(agentId, () => scrubRemovedNow(deps, agentId, runtimeRef, running, log, opts.settle !== false));
}

/**
 * A volume put back as a copy made at `since` (a backup restored) holds the
 * deploy key and the clone of each repo it had then (HB-2104). Those taken off
 * this agent since come off again, here, before it can start; one that does
 * not stays recorded, and its next start tries again: their names, for the
 * owner to be told, as the agent may start with the key.
 */
export async function removeReposAgain(
  deps: Parameters<typeof scrubRemovedDataSources>[0],
  agentId: string,
  runtimeRef: string,
  since: number,
  log: (event: string, detail: Record<string, unknown>) => void = () => {},
): Promise<string[]> {
  const { store } = deps;
  const owed = new Map(store.dataSourceRemovals(agentId).map((r) => [r.id, r.secretRef]));
  for (const r of store.dataSourcesRemovedSince(agentId, new Date(since).toISOString())) {
    store.addDataSourceRemoval({ ...r, agentId, secretRef: owed.get(r.id) });
  }
  if (store.dataSourceRemovals(agentId).length) await scrubRemovedDataSources(deps, agentId, runtimeRef, false, log);
  return store.dataSourceRemovals(agentId).flatMap((r) => r.mountName ?? []);
}

/** On the card of a repo its agent's restored copy is too old to have (HB-2104). */
export const SHARED_SINCE_THE_COPY = 'It was shared after the backup this agent was restored from was made. A rebuild puts it on the agent.';

/** The other way round: the repos that came onto the agent since the copy was made (added before it, perhaps, their key at the host later) are not on it, and their cards say so until a sync. Their names. */
export function markReposSharedSince(store: Pick<Store, 'listDataSources' | 'setDataSourceSync'>, agentId: string, since: number): string[] {
  const missing = store.listDataSources(agentId).filter((d) => d.kind === 'git' && Date.parse(d.onAgentSince ?? d.createdAt) >= since);
  for (const d of missing) store.setDataSourceSync(agentId, d.id, SHARED_SINCE_THE_COPY, true);
  return missing.map((d) => d.mountName);
}

/**
 * `settle` false scrubs the volume and records nothing: a move scrubs the
 * copy before it starts, and the copy may yet be thrown away by a rollback
 * that restarts the source with the key still on it (HB-0317).
 */
async function scrubRemovedNow(
  deps: { store: Store; secrets: SecretStore; provider: RuntimeProvider },
  agentId: string,
  runtimeRef: string | null | undefined,
  running: boolean,
  log: (event: string, detail: Record<string, unknown>) => void,
  settle: boolean,
): Promise<boolean> {
  const { store, secrets, provider } = deps;
  for (const r of store.dataSourceRemovals(agentId)) {
    if (r.secretRef && settle) {
      try {
        await secrets.delete(r.secretRef);
        store.settleDataSourceRemoval(r.id, { secret: true });
      } catch (err) {
        log('datasource.key_left', { agentId, where: 'secret store', error: String((err as Error)?.message ?? err).slice(0, 200) });
      }
    }
    if (!r.mountName) continue;
    // Never a shape the script can't hold safely (no "..", no leading dot):
    // nothing of ours is there.
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(r.mountName)) { if (settle) store.settleDataSourceRemoval(r.id, { volume: true }); continue; }
    // Added again under the same name with a key of its own: its sync writes
    // the new key over the old one, and scrubbing that would take the new one.
    // Whether it has is asked of the volume, by the key's hash: the new row
    // alone used to settle it, its sync not yet run, and the old key stayed
    // with nothing left to take it off (HB-0963).
    const again = store.listDataSources(agentId).filter((d) => d.kind === 'git' && d.mountName === r.mountName);
    const keyed = again.find((d) => !!d.secretRef);
    let unlessKeySha256: string | undefined;
    if (keyed) {
      try { unlessKeySha256 = createHash('sha256').update(await secrets.get(keyed.secretRef!), 'utf8').digest('hex'); } catch (err) {
        log('datasource.key_left', { agentId, name: r.mountName, where: 'volume', error: String((err as Error)?.message ?? err).slice(0, 200) });
        continue;
      }
    }
    if (!runtimeRef) continue;
    // The key, and the clone unless a source of that name (public) owns the
    // folder now (HB-0002). Judged by what is left, not by each command's exit.
    const script = buildGitRemovalScript(r.mountName, r.repoUrl, { keepClone: again.length > 0, unlessKeySha256 });
    const res = await (running ? provider.execShell(runtimeRef, script) : provider.execShellOnVolume(runtimeRef, script)).catch(() => undefined);
    if (res?.code === 0) {
      if (!settle) continue;
      store.settleDataSourceRemoval(r.id, { volume: true });
      log('datasource.key_removed', { agentId, name: r.mountName, clone: !!r.repoUrl && !again.length });
    } else {
      log('datasource.key_left', { agentId, name: r.mountName, where: 'volume' });
    }
  }
  return store.dataSourceRemovals(agentId).length === 0;
}
