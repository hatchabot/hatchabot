import { existsSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { Agent } from '../../domain/types.js';
import type { Store } from '../../store/store.js';
import { hostPathTargetProblem, sharePathProblem } from '../../domain/sharePaths.js';
import { folderMountNameProblem, MAX_DATA_SOURCES, MAX_MOUNT_NAME } from './dataSourceLimits.js';

/**
 * Whether a folder of this machine may be given to an agent, and the name it
 * would have there: one check for the add route (dataSources.ts), an import's
 * list of the folders its copy asked for (transfer.ts) and the Data tab's
 * offer of them (agentView.ts), so the list offers only what Add takes
 * (HB-1999). The path's rules (sharePaths.ts), that it is a folder here, that
 * one at its own path does not cover the agent's own, and the name the add
 * route makes: /data/<its basename>, or a label flattened from the path for
 * one at its own path. Who asks, on which machine the agent runs, and a clash
 * with its other sources are the callers'.
 */
export function folderShare(p: string, atHostPath: boolean): { mountName: string; problem?: undefined } | { problem: string; mountName?: undefined } {
  const problem = sharePathProblem(p);
  if (problem) return { problem };
  if (!existsSync(p)) return { problem: `No such folder on this machine: ${p}` };
  // A file was saved as a folder, and its own Check then said it was not one (HB-0361).
  let isFolder: boolean | undefined;
  try { isFolder = statSync(p, { throwIfNoEntry: false })?.isDirectory(); } catch { /* unreadable: judged as not there */ }
  if (isFolder === undefined) return { problem: `No such folder on this machine: ${p}` };
  if (!isFolder) return { problem: `${p} is a file, not a folder. Give the folder it is in.` };
  const targetProblem = atHostPath ? hostPathTargetProblem(p) : undefined;
  if (targetProblem) return { problem: targetProblem };
  // No longer than a template or a full copy carries (HB-0320): a /data
  // folder lives at its name, so a longer one is refused.
  const mountName = folderMountName(p, atHostPath);
  if (!atHostPath && mountName.length > MAX_MOUNT_NAME) {
    return { problem: `The folder's name is over ${MAX_MOUNT_NAME} characters, longer than a copy of the agent can carry. Rename it, or share a folder with a shorter name.` };
  }
  const nameProblem = folderMountNameProblem(mountName);
  if (nameProblem) return { problem: nameProblem };
  return { mountName };
}

/**
 * The name a folder lives at: /data/<its basename>, or for one at its own
 * path a label flattened from the path, which is only a label, so it is cut
 * short, with room for a "-n".
 */
export function folderMountName(p: string, atHostPath: boolean): string {
  if (!atHostPath) return basename(p.replace(/\/+$/, ''));
  const label = p.replace(/^\/+|\/+$/g, '').replace(/[^\w.-]+/g, '-');
  return label.length > MAX_MOUNT_NAME ? label.slice(0, MAX_MOUNT_NAME - 8) : label;
}

/** What these read of the store: an agent's sources, its timeline, and its host. */
export type FolderAskStore = Pick<Store, 'listDataSources' | 'listEvents' | 'getHost'>;

/** The names an agent's sources already live at: its legacy folders' and every data source's. */
export function sourceNamesTaken(store: Pick<Store, 'listDataSources'>, agent: Agent): Set<string> {
  return new Set([
    ...(agent.sharedPaths ?? []).map((x) => basename(x.replace(/\/+$/, ''))),
    ...store.listDataSources(agent.id).map((d) => d.mountName),
  ]);
}

/** One folder an import was asked for and did not give (HB-1999). */
export interface FolderAsked { path: string; access: 'ro' | 'rw'; atHostPath?: true }

/** The timeline line an import writes for each (transfer.ts), which the agent's view and its next export read back. */
export const FOLDER_TO_CONFIRM = 'import.folder_to_confirm';

const bare = (p: string) => p.replace(/\/+$/, '') || '/';

/**
 * The most folders one import lists, as many as a copy's data sources and its
 * legacy folders (at most 8) come to: the lines read back, and what a copy's
 * own list of them (`foldersAsked`) may hold.
 */
export const MAX_FOLDERS_ASKED = MAX_DATA_SOURCES + 8;

/**
 * The folders an import of this agent was asked for that it has not been
 * given since: its newest `import.folder_to_confirm` lines, oldest first,
 * once each, less the folders it has now. They live in its timeline, which
 * keeps its newest 200 lines (Store.recordEvent): once it has moved on that
 * far, they are no longer listed (docs/troubleshooting/moves-copies-and-adopts.md).
 * Not checked against this machine: an export carries them on as they are,
 * in a field of their own (transfer.ts, ExportManifest's `foldersAsked`).
 */
export function foldersStillAsked(store: FolderAskStore, agent: Agent): FolderAsked[] {
  const have = new Set([
    ...(agent.sharedPaths ?? []).map(bare),
    ...store.listDataSources(agent.id).flatMap((d) => (d.kind === 'folder' && d.hostPath ? [bare(d.hostPath)] : [])),
  ]);
  const lines = store.listEvents([agent.id], MAX_FOLDERS_ASKED, { eventLike: [FOLDER_TO_CONFIRM] })
    .filter((e) => e.event === FOLDER_TO_CONFIRM).reverse();
  return lines.flatMap(({ detail: { path, access, atHostPath } = {} }) => {
    if (typeof path !== 'string' || !path || (access !== 'ro' && access !== 'rw') || have.has(bare(path))) return [];
    have.add(bare(path));
    return [{ path, access, ...(atHostPath === true ? { atHostPath: true as const } : {}) }];
  });
}

/**
 * Those of them its owner can add now, as the Data tab offers them: none
 * while it runs on another machine (whose docker cannot see this machine's
 * folders), and each only while it passes `folderShare` and its name is free.
 */
export function foldersToOffer(store: FolderAskStore, agent: Agent): FolderAsked[] {
  if (store.getHost(agent.hostId)?.kind !== 'local') return [];
  const taken = sourceNamesTaken(store, agent);
  return foldersStillAsked(store, agent).filter((f) => {
    const share = folderShare(f.path, f.atHostPath === true);
    return share.mountName !== undefined && (f.atHostPath || !taken.has(share.mountName));
  });
}
