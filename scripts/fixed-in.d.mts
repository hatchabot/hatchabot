/** scripts/fixed-in.mjs (HB-1925): the playbook's "Fixed in" markers added since the last release, filled with the release that ships them. */
export const PLAYBOOK: string;
export const PLAYBOOK_DIR: string;
export const MARKER: RegExp;
export function fillLine(line: string, version: string): string | null;
export interface Entry { title: string; body: string; field?: { from: number; to: number; text: string } }
export function entriesOf(text: string): Entry[];
export function pendingClauses(text: string): string[];
export function compareVersions(a: string, b: string): number;
export function previousTag(root: string, rev: string, version?: string): { error: string; tag?: undefined } | { error?: undefined; tag: string | undefined };
export interface Marker { file: string; title: string; n: number; from: number; to: number; text: string; fresh: string[] }
export function plan(root: string, version: string): { error: string } | {
  error?: undefined;
  prev: string | undefined;
  writes: Record<string, string>;
  filled: Marker[];
  unplaced: Marker[];
  mixed: Marker[];
  older: Marker[];
};
export function markersAt(root: string, rev: string, version?: string): { error: string } | {
  error?: undefined;
  prev: string | undefined;
  added: Marker[];
  mixed: Marker[];
  older: Marker[];
};
