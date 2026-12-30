/**
 * What an agent's shared folders were when its container was made (HB-2118).
 *
 * Docker makes a missing `-v` folder itself, empty and owned by root, at the
 * container's start. So a folder that is gone (renamed, moved, on a drive
 * that is not plugged in) is left out of the build (runtimeSpec.ts), kept
 * here for its card and its AGENTS.md, and judged again at the next build.
 *
 * What can be told, and what cannot: a path with nothing at it is gone. A
 * folder that is there, empty, on its parent's own disk and owned by root is
 * what Docker leaves, and what the mount point of an unplugged drive often
 * looks like, and also what `sudo mkdir` makes: it is mounted, and said, not
 * judged. Where Docker runs as the person (rootless, Docker Desktop), or the
 * mount point is theirs, it looks like any empty folder.
 */
import { lstatSync, opendirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Agent } from '../../domain/types.js';
import type { Store } from '../../store/store.js';

/** Left out: `gone`, or `runner` (its agent is on another machine, whose Docker cannot see it). Mounted, but `empty`: empty and owned by root. */
export type FolderAtBuild = 'gone' | 'runner' | 'empty';
/** Every folder of a build, by path; `mounted`: with nothing to say of it. */
export type FoldersAtBuild = Record<string, FolderAtBuild | 'mounted'>;

/** The folder as it is on this machine now; undefined when there is nothing to say of it, or it cannot be looked at. */
export function folderNow(path: string): 'gone' | 'empty' | 'empty-root' | undefined {
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) return 'gone';
    const st = statSync(path);
    if (!st.isDirectory()) return undefined;
    const dir = opendirSync(path);
    try { if (dir.readSync()) return undefined; } finally { dir.closeSync(); }
    return st.uid === 0 && st.dev === statSync(dirname(path)).dev ? 'empty-root' : 'empty';
  } catch { return undefined; }
}

/** Every folder an agent is given, the older read-only ones too. */
function folderPaths(store: Pick<Store, 'listDataSources'>, agent: Agent): string[] {
  return [...new Set([
    ...(agent.sharedPaths ?? []),
    ...store.listDataSources(agent.id).flatMap((d) => (d.kind === 'folder' && d.hostPath ? [d.hostPath] : [])),
  ])];
}

/** Its folders as a container made now, on a host of this kind, would find them. */
export function judgeFolders(store: Pick<Store, 'listDataSources'>, agent: Agent, here: boolean): FoldersAtBuild {
  const out: FoldersAtBuild = {};
  for (const p of folderPaths(store, agent)) {
    const now = here ? folderNow(p) : undefined;
    out[p] = !here ? 'runner' : now === 'gone' ? 'gone' : now === 'empty-root' ? 'empty' : 'mounted';
  }
  return out;
}

/** Kept once a container is made from what `judgeFolders` said. */
export function recordFoldersAtBuild(store: Pick<Store, 'setAgentHold' | 'clearAgentHold'>, agentId: string, folders: FoldersAtBuild): void {
  if (Object.keys(folders).length) store.setAgentHold(agentId, 'folders-at-build', JSON.stringify(folders));
  else store.clearAgentHold(agentId, 'folders-at-build');
}

function builtWith(store: Pick<Store, 'agentHold'>, agentId: string): FoldersAtBuild | undefined {
  try { return JSON.parse(store.agentHold(agentId, 'folders-at-build') ?? 'null') as FoldersAtBuild | null ?? undefined; }
  catch { return undefined; }
}

/** What its container's build found, by path: only the folders there is something to say of. */
export function foldersAtBuild(store: Pick<Store, 'agentHold'>, agentId: string): Map<string, FolderAtBuild> {
  return new Map(Object.entries(builtWith(store, agentId) ?? {}).flatMap(([p, f]) => (f === 'mounted' ? [] : [[p, f] as const])));
}

/**
 * A folder its container was made with is gone: a start of that container
 * would have Docker make it. Its start is a rebuild instead (power.ts,
 * hibernate.ts), which leaves it out. Asked of what it was made with, also a
 * folder no longer shared; of its shares where that is not kept (made by an
 * older release).
 */
export function folderGoneSinceBuild(store: Pick<Store, 'listDataSources' | 'agentHold' | 'getHost'>, agent: Agent): boolean {
  if (store.getHost(agent.hostId)?.kind !== 'local') return false;
  const built = builtWith(store, agent.id);
  const mounted = built ? Object.keys(built).filter((p) => built[p] === 'mounted' || built[p] === 'empty') : folderPaths(store, agent);
  return mounted.some((p) => folderNow(p) === 'gone');
}
