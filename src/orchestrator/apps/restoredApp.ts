/**
 * An agent's App once its volume was put back as a copy holds it (a backup
 * restored, HB-2102). Its code, settings and scheduled tasks are on the
 * volume, so they are that copy's now, while its record is Hatchabot's and
 * still named what ran before: Update said "Already running the newest
 * commit." over the old code, and one stopped since ran again with no App
 * row to stop it from. So the record follows the volume, and the restore
 * says what changed.
 */
import { randomUUID } from 'node:crypto';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { AgentApp, Store } from '../../store/store.js';
import { redactConsoleIdentities } from '../../domain/consoleIdentityShape.js';
import { rethrowIfCrash } from '../coordination/operations.js';
import { currentSha, liveManifest, type AppManifest, type InstallDeps } from './apps.js';

/**
 * What the 'app-stop' hold keeps: a mark (`id`) of its own for each Stop (a
 * submission whose source was being read before it is refused), and each App
 * that left the agent, stopped or replaced by another, with when and since
 * when it is back, for a copy from before then. One written by v2.212.0 or
 * older is the bare mark.
 */
interface Left { at: string; back?: string; app: AgentApp }
/** How many are kept: one a night of the backups' usual keep days would be more than anyone changes. */
const LEFT_KEPT = 10;

function readMark(hold: string | undefined): { id?: string; left: Left[] } {
  try {
    const m = JSON.parse(hold ?? '') as { id?: string; left?: Left[] } | null;
    if (m && typeof m === 'object') return { id: m.id, left: m.left ?? [] };
  } catch { /* the bare mark, or none */ }
  return { id: hold, left: [] };
}
/** The last Stop's mark alone: an App replaced or back again is no Stop. */
export const stopMark = (hold: string | undefined): string | undefined => readMark(hold).id;

type AppRecord = Pick<Store, 'getAgentApp' | 'setAgentApp' | 'deleteAgentApp' | 'agentHold' | 'setAgentHold'>;

/** A Stop: a mark of its own, what left before it kept. */
export function noteAppStop(store: AppRecord, agentId: string): void {
  store.setAgentHold(agentId, 'app-stop', JSON.stringify({ ...readMark(store.agentHold(agentId, 'app-stop')), id: randomUUID() }));
}

/** The App this agent runs from now on (undefined: none), and which one left or is back by it. In the caller's transaction. */
export function changeAgentApp(store: AppRecord, agentId: string, next: AgentApp | undefined): void {
  const had = store.getAgentApp(agentId), now = new Date().toISOString();
  if (had?.app !== next?.app) {
    const { id, left } = readMark(store.agentHold(agentId, 'app-stop'));
    const back = next && left.findLast((l) => l.app.app === next.app && !l.back);
    if (back) back.back = now;
    if (had) left.push({ at: now, app: had });
    if (had || back) store.setAgentHold(agentId, 'app-stop', JSON.stringify({ id, left: left.slice(-LEFT_KEPT) }));
  }
  if (next) store.setAgentApp(next); else store.deleteAgentApp(agentId);
}

/** Read on the stopped agent's volume, and nothing of it written: what it says of its App is a release's name, and that release's own manifest. */
const onVolume = (provider: RuntimeProvider, runtimeRef: string): InstallDeps => ({
  provider: { execShell: (ref: string, script: string) => provider.execShellOnVolume(ref, script, { readOnly: true }) } as unknown as RuntimeProvider,
  runtimeRef, facts: { slug: '', name: '', timezone: '' },
});

/**
 * `copiedAt`: when the copy was made. What to tell the owner: nothing when
 * what runs is what the record says. The App recorded is looked for first,
 * then each that left since the copy: another put in its place, or one
 * stopped, still has its tasks there.
 */
export async function followRestoredApp(
  { store, provider, log }: { store: AppRecord & Pick<Store, 'transact'>; provider: RuntimeProvider; log: (e: string, d: Record<string, unknown>) => void },
  agentId: string, runtimeRef: string, copiedAt: number,
): Promise<string[]> {
  const recorded = store.getAgentApp(agentId);
  const { left } = readMark(store.agentHold(agentId, 'app-stop'));
  /** Off when the copy was made: its code stays there, and its tasks are not. */
  const offThen = (app: string) => left.some((l) => l.app.app === app && Date.parse(l.at) < copiedAt && !(l.back && Date.parse(l.back) <= copiedAt));
  const since = left.filter((l) => Date.parse(l.at) >= copiedAt).map((l) => l.app).reverse();
  const candidates = [...(recorded ? [recorded] : []), ...since].filter((a, i, all) => all.findIndex((b) => b.app === a.app) === i);
  const change = (next: AgentApp | undefined) => store.transact(() => changeAgentApp(store, agentId, next), 'immediate');
  const d = onVolume(provider, runtimeRef);
  const said: string[] = [];
  for (const was of candidates) {
    const name = (was.manifest as AppManifest).name;
    try {
      const runs = await currentSha(d, was.app);
      if (!runs || offThen(was.app)) {
        if (was === recorded) {
          said.push(runs ? `Its app ${name} was stopped when that copy was made, so it does not run: install it again from ${was.source}.`
            : `Its app ${name} was installed after that copy was made, so it is not on the agent any more: install it again from ${was.source}.`);
        }
        continue;
      }
      if (was === recorded && was.sha.startsWith(runs)) return [];
      const release = was.sha.startsWith(runs) ? { sha: was.sha, manifest: was.manifest }
        : was.previousSha?.startsWith(runs) ? { sha: was.previousSha, manifest: was.previousManifest }
          : { sha: runs, manifest: await liveManifest(d, was.app, runs) ?? was.manifest };
      // As a roll back records it, but with no way back to the release that was newer: its code is not on this volume.
      change({ ...was, ...release, previousSha: undefined, previousManifest: undefined, installedAt: new Date().toISOString(), testOk: undefined, guidanceNotice: undefined });
      return [...said, was === recorded
        ? `Its app ${name} is back on the release it ran then (${runs}): Update on its App row puts the newest one on.`
        : `Its app ${name}, ${recorded ? 'replaced' : 'stopped'} since that copy was made, runs again: Stop app on its App row stops it.`];
    } catch (err) {
      rethrowIfCrash(err);
      log('restore.app_unread', { agentId, error: redactConsoleIdentities(String((err as Error)?.message ?? err)).slice(0, 200) });
      return [...said, was === recorded ? `Which release of its app ${name} runs now could not be told: Update on its App row puts the newest one on.`
        : `Whether its app ${name}, which left it since that copy was made, runs again could not be told: look for its scheduled tasks on the agent's Tasks page.`];
    }
  }
  if (recorded) change(undefined);
  return said;
}
