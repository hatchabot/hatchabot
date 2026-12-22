type ReleaseNumbers = readonly [number, number, number];
export function compareReleaseNumbers(left: ReleaseNumbers, right: ReleaseNumbers): number;
export interface ReleaseLabel {
  numbers: ReleaseNumbers;
  release: string;
  year: string;
  month: string;
  patch?: string;
  suffix: string;
  metadata?: string;
  complete: boolean;
}
export function parseRelease(label: string | undefined): ReleaseLabel | undefined;
export function moveMemoryPort(label: string | undefined): boolean | undefined;
export function moveRelease(label: string | undefined): string | undefined;
export function isPublishedRelease(label: string): boolean;
export function recordedRelease(label: string | undefined): string | undefined;
export function buildRelease(label: string | undefined, defaultLabel?: string): string | undefined;
export function atLeast(label: string | undefined, minimum: ReleaseNumbers, form: 'month' | 'patch' | 'stable'): boolean | undefined;
export declare const FIRST_ENGINELESS_OPENCLAW: readonly [2026, 8, 0];
export function supportsSessionMemoryHook(label: string | undefined): boolean;
export function needsSharedEmbedder(label: string | undefined): boolean | undefined;
export function needsPortHeal(label: string | undefined): boolean;
export function memoryKeyPrefix(label: string | undefined): 'memory.search' | 'agents.defaults.memorySearch';
export declare const UNREPORTED_SEARCH_ACTIVATION_RELEASE: string;
export declare const PRACTICE_OPENCLAW: string;
export declare const practiceVersionOutput: RegExp;
export function isPracticeRelease(label: string): boolean;
export function versionBehind(a: string, b: string): boolean;
