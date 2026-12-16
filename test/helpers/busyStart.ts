import { readerHome, readerOptions, shellWord } from './scriptEnv.js';
import childProcess from 'node:child_process';
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';

/**
 * For the tests of the health waits of scripts/restart.sh and
 * deploy-release.sh while a start is busy with its database (the
 * <database>.schema-work.<pid> markers, HB-1634).
 */

/** A process that is there for the whole test: the test's own. */
export const LIVE_PID = process.pid;

/** Another process that is there for the whole test: the test runner that started this one. */
export const OTHER_LIVE_PID = process.ppid;

/** A process that was and is gone: a child that has ended. */
export function gonePid(): number {
  const home = readerHome('hb-ended-process-');
  try {
    const child = childProcess.spawnSync(process.execPath, ['-e', '0'], readerOptions(home));
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error(`PID probe exited with ${child.status}: ${child.stderr}`);
    return child.pid;
  } finally { rmSync(home, { recursive: true, force: true }); }
}

/** The marker a start writes, made up: its pid, and what it does. */
export const markerText = (pid: number, doing = 'copying the database before schema step 9'): string =>
  `pid ${pid}\nsince 2026-12-05T10:00:00.000Z\ndoing ${doing}\n`;

/** Writes `pid`'s marker beside `db`; `beforeBoot`: last written in 2000, before this machine started. */
export function writeMarker(db: string, pid: number, beforeBoot = false): string {
  const f = `${db}.schema-work.${pid}`;
  writeFileSync(f, markerText(pid));
  if (beforeBoot) utimesSync(f, new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
  return f;
}

/**
 * `sleep` as a bash function the script is given (exported: BASH_FUNC_…):
 * it waits for nothing, and moves the script's own clock (SECONDS) on by its
 * seconds instead, writing to `clock` where the clock was when the script
 * chose to wait on. A wait of 30 minutes runs as it would, in a second or
 * two, with nothing real asleep. Real time moves the clock too.
 */
export function clockedSleep(clock: string): Record<string, string> {
  return { 'BASH_FUNC_sleep%%': `() { echo "$SECONDS" >> ${shellWord(clock)}; SECONDS=$((SECONDS + \${1%%.*})); }` };
}

/**
 * How long the script waited on, by its clock: from its first sleep (the
 * wait's first probe; a deploy checks out and installs first) to the latest
 * it chose to wait on (0: it never slept).
 */
export function clockReached(clock: string): number {
  if (!existsSync(clock)) return 0;
  const at = readFileSync(clock, 'utf8').split('\n').filter(Boolean).map(Number);
  return at.length ? Math.max(...at) - Math.min(...at) : 0;
}

/** What a probe changes in the markers beside `db`: at call `at`, `pid`'s marker is written, or, with `gone`, removed. */
export interface MarkerChange { at: number; pid: number; gone?: boolean; doing?: string }

/**
 * The body of a curl shim for a busy start: it counts its calls in `count`
 * and makes each change to the markers beside `db` (<db>.schema-work.<pid>)
 * at its call; from call `up` on, `answer` runs (the service answers), and
 * before, it fails as a refused connection.
 */
export function busyCurl(o: { count: string; db: string; changes: MarkerChange[]; up: number; answer: string }): string {
  const changes = o.changes.map((c) => {
    const f = shellWord(`${o.db}.schema-work.${c.pid}`);
    const act = c.gone ? `rm -f ${f}` : `printf %s ${shellWord(markerText(c.pid, c.doing))} > ${f}`;
    return `if [ "$n" = ${c.at} ]; then ${act}; fi\n`;
  }).join('');
  return `n=$(cat ${shellWord(o.count)} 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > ${shellWord(o.count)}
${changes}if [ "$n" -ge ${o.up} ]; then ${o.answer}; exit 0; fi
exit 7
`;
}
