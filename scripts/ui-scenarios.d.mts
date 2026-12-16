/** A file of scripts/ui/: its name there and its text. */
export type UiFile = { name: string; text: string };
/** A scenario: its name, its file and line, and the suite it is in (T desktop, P phone widths, L a rotated phone; null outside them). */
export type UiScenario = { name: string; file: string; line: number; suite: 'T' | 'P' | 'L' | null };
/** The files of `dir` in the order `list` gives them. */
export function readUiFiles(dir: string, list: string[]): UiFile[];
/** The scenario files there are in `dir`: its .js files, sorted. */
export function uiFilesIn(dir: string): string[];
/** A folder or a script by another extension in `dir`, which would never run (dotfiles and `x.js~` left alone). */
export function strayUiFiles(dir: string): string[];
/** The code the page runs: the files' statements, in their order, in one function called at once; with `only`, the others left out of the run. */
export function joinScenarios(files: UiFile[], only?: string[], seed?: number): string;
/** What --only was given (`--only a,b`, `--only=c`), whether one had nothing after it, and words that are no option's value (`--only a b`: b). */
export function onlyPatterns(argv: string[]): { patterns: string[]; missing: boolean; stray: string[] };
/** The scenarios --only picks, in run order (a name, or a start of names ending in `*`), and the patterns that pick none. */
export function pickScenarios(index: UiScenario[], patterns: string[]): { picked: UiScenario[]; unmatched: string[] };
/** Every scenario of the files, in the order they run. */
export function scenarioIndex(files: UiFile[]): UiScenario[];
/** What is wrong with the scenario files (`listed`: UI_FILES; `files`: those read; `present`: the folder's), one line each, with the file. */
export function uiFileProblems(listed: string[], files: UiFile[], present: string[], stray?: string[]): string[];
export function shuffleSeed(argv: string[]): number | undefined;
