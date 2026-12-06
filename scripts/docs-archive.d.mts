/** scripts/docs-archive.mjs (HB-1632): the record files' moves, as functions of their texts. */
export const FINISHED: RegExp;
export const WORK_LEFT: RegExp[];
export function statusNow(status: string): string;
export function workLeft(status: string): string | undefined;
export function isFinished(status: string): boolean;
export const BACKLOG: string;
export const BACKLOG_ARCHIVE: string;
export const BACKLOG_POINTER: string;
export function statusOf(item: string): string;
export function itemId(item: string): string | undefined;
export function parseBacklog(text: string): { head: string; sections: Array<{ heading: string; top: string; items: string[] }> };
export function archiveBacklog(backlog: string, archive: string | undefined): { backlog: string; archive: string | undefined; moved: string[]; back: string[] };
export function duplicateIds(files: Record<string, string>): string[];

export const CHANGELOG: string;
export const CHANGELOG_DIR: string;
export function changelogCut(newest: number[]): number[];
export function changelogFile(version: number[]): string;
export function parseChangelog(text: string): { head: string; sections: string[]; foot: string };
export function archiveChangelog(changelog: string, archives?: Record<string, string>): { changelog: string; archives: Record<string, string>; moved: string[] };
export function changelogVersionsTwice(files: Record<string, string>): string[];

export const PLAYBOOK: string;
export const PLAYBOOK_DIR: string;
export const PLAYBOOK_MAX_BYTES: number;
export const PLAYBOOK_PART_BYTES: number;
export function playbookBlocks(text: string): string[];
export function entryTitles(text: string): string[];
export function areaBody(text: string): string;
export function indexAreas(index: string): Array<{ label: string; file: string }>;
export function joinPlaybook(bodies: string[]): string;
export function writeIndex(head: string, areas: Array<{ label: string; file: string; text: string }>): string;
export function splitPlaybook(text: string): { index: string; files: Array<{ name: string; text: string }> };
export function refreshPlaybook(index: string, files: Record<string, string>): { index: string; errors: string[] };
export function areaCovers(text: string): string;

export const PLAYBOOK_AREAS: string;
export function areaChunks(text: string): { head: string; chunks: string[] };
export function regroupPlaybook(
  index: string,
  files: Record<string, string>,
  mapping: { from?: string[]; areas?: Record<string, string>; covers?: Record<string, string>; entries?: Record<string, string> },
  options?: { tamper?: (after: Record<string, string>) => void },
): {
  index: string; writes: Record<string, string>; removes: string[];
  moved: Array<{ title: string; from: string; to: string }>; skipped: Array<{ title: string; from: string; to: string }>; errors: string[];
};

export const FAMILIES: string[];
export function plan(root: string, which?: string[]): { writes: Record<string, string>; removes: string[]; said: string[]; errors: string[] };

export const MAP: string;
export const MAP_DIR: string;
export const MAP_INDEX_NOTE: string;
export function mapIndexAreas(index: string): Array<{ label: string; file: string }>;
export function writeMapIndex(head: string, areas: Array<{ label: string; file: string }>): string;
export function splitMap(text: string, options?: { tamper?: (files: Array<{ name: string; label: string; text: string }>) => void }): { index: string; files: Array<{ name: string; text: string }> };
export function refreshMap(index: string, files: Record<string, string>): { index: string; errors: string[] };
