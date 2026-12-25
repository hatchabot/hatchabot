import childProcess from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

/**
 * The scripts that find their install from their own folder, and read its
 * `.env` and the docker context written down beside the database it names:
 * with-docker.sh's probe, candidate-gate.sh (HB-1734).
 */
export const READS_ITS_FOLDER = ['with-docker.sh', 'candidate-gate.sh'] as const;

/**
 * The path to run one of `READS_ITS_FOLDER` from in a test, checked to be a
 * copy (or a link to one) in a folder under the system's temp folder. Run
 * from the checkout's scripts/, it read the checkout's real `.env` and the
 * record of the live database that names (S14 review 1 #1).
 * test/scriptTestsSandbox.test.ts holds every spawn or exec in a test that
 * names one, as its program or under any shell, to this (S14 review 2 #3).
 */
export function sandboxedScript(path: string): string {
  const folder = realpathSync(dirname(resolve(path)));
  const temp = realpathSync(tmpdir());
  const checkout = realpathSync(process.cwd());
  const inside = (a: string, b: string) => a === b || a.startsWith(b + sep);
  // Under the temp folder, and not the checkout's own scripts/ where the checkout itself is under it.
  if (!inside(folder, temp) || (inside(folder, checkout) && !inside(temp, checkout))) {
    throw new Error(`${path} would read the .env of ${dirname(folder)}, not a test's own folder under ${temp}: copy the script there first`);
  }
  return path;
}

/**
 * Variables a test read from somewhere else (a settings file it wrote, a
 * workflow's env lines, an agent's env file), to merge over a fixture's
 * environment: refused when they name PATH, so the fixture's PATH is the
 * one the process gets (HB-1915).
 */
export function pathFree<T extends Record<string, string | undefined>>(vars: T): T {
  if (Object.hasOwn(vars, 'PATH')) throw new Error('These variables would set PATH over the fixture\'s own');
  return vars;
}

/**
 * The environment for a test that runs one of the real shell scripts, built
 * from scratch. Never spread process.env into it: a HATCHABOT_DB or
 * HATCHABOT_BACKUP_DIR exported in the shell that ran `npm test` reached the
 * script under test, and uninstall.sh --purge would then have deleted the real
 * data directory (review, 2026-10-09). Only what is named here gets through:
 * a temp HOME, the PATH the test gives (its shims first), git with no hooks
 * and no user or system config, and a made-up author.
 */
export function scriptEnv(home: string, path: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    HOME: home,
    PATH: path,
    LANG: 'C.UTF-8',
    TERM: 'dumb',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
    ...extra,
  };
}

function checkedEnvironment<T extends { env: NodeJS.ProcessEnv }>(home: string, path: string, options: T): T {
  if (options.env.HOME !== home || options.env.PATH !== path) {
    throw new Error('Expected the fixture HOME and exact private PATH');
  }
  // Node copies the parent's coverage directory even into an explicit child env unless this key is present.
  return { ...options, env: { ...options.env, NODE_V8_COVERAGE: '' } };
}

/**
 * The temp folder a fixture's folders are made in, as this process found it
 * (test/support/tempFolder.ts makes it absolute and without a `:` before any
 * test file loads this): a folder pathEntry takes is inside it.
 */
const TEST_TEMP = realpathSync(tmpdir());
/** This process's user, read once as the helpers load: a test may mock process.getuid for its own reasons (usageLogLines). */
const OWN_UID = process.getuid?.();

/**
 * Whether `dir` is a folder a test made: inside the tests' temp folder (not
 * it, and not reached through a link from there to a folder elsewhere), and
 * it and each folder above it there this process's user's.
 */
function madeByTheTest(dir: string): boolean {
  let real: string;
  try { real = realpathSync(dir); } catch { return false; }
  if (!real.startsWith(TEST_TEMP + sep)) return false;
  for (let at = real; at !== TEST_TEMP; at = dirname(at)) {
    const st = statSync(at);
    if (!st.isDirectory() || (OWN_UID !== undefined && st.uid !== OWN_UID)) return false;
  }
  return true;
}

/**
 * A folder a fixture made, as one PATH entry (HB-1915). Put on a PATH, a
 * folder whose path holds a `:` split in two: its shims were not found, and
 * a script under test ran the machine's own command from the folders after
 * it. Refused, with nothing written there: a relative folder (another one
 * from another cwd), and one the test did not make (madeByTheTest).
 *
 * A folder whose path has a `:` is given as a link to it, `bin` in a new
 * folder of the fixture's own in the tests' temp folder (which has no `:`,
 * test/support/tempFolder.ts). That folder goes in `cleanup`, the list the
 * fixture removes at its teardown, so the link goes with the fixture; with no
 * such list, the folder is refused.
 *
 * Before it is used, a command is put there under a name no file has
 * (made exclusively: a file already there is left as it was) and run by that
 * name with this entry alone on PATH: it is found there, and the mount lets
 * it run, or the fixture fails before a script can fall through to a host
 * command.
 */
export function pathEntry(dir: string, cleanup?: string[]): string {
  if (!isAbsolute(dir)) throw new Error(`Expected an absolute folder for PATH, got ${dir}`);
  if (!madeByTheTest(dir)) throw new Error(`Not a folder this test made under ${TEST_TEMP}: ${dir}`);
  let entry = dir;
  if (dir.includes(':')) {
    if (!cleanup) throw new Error(`A folder whose path has a ":" would be two entries on PATH, and with no cleanup list for a link to it, it is refused: ${dir}`);
    if (TEST_TEMP.includes(':')) throw new Error(`The tests' temp folder has a ":": ${TEST_TEMP}`);
    const links = mkdtempSync(join(TEST_TEMP, 'hb-bin-'));
    cleanup.push(links);
    entry = join(links, 'bin');
    symlinkSync(dir, entry);
  }
  let probe = '';
  for (let n = 0; !probe; n++) {
    const name = `.hb-path-probe-${process.pid}${n ? `.${n}` : ''}`;
    try {
      writeFileSync(join(dir, name), '#!/bin/sh\nexit 0\n', { mode: 0o700, flag: 'wx' });
      probe = name;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 100) throw err;
    }
  }
  try {
    const options = { stdio: 'ignore' as const, cwd: entry, env: scriptEnv(entry, entry, { TMPDIR: entry }) };
    childProcess.execFileSync(probe, [], checkedEnvironment(entry, entry, options));
  } finally { rmSync(join(dir, probe), { force: true }); }
  return entry;
}

/**
 * A new folder for a fixture's executables, `bin` in `root`, as one PATH
 * entry (pathEntry; a link to it in a folder added to `cleanup` when its
 * path has a `:`).
 */
export function fixtureBin(root: string, cleanup?: string[]): string {
  const bin = join(root, 'bin');
  mkdirSync(bin, { mode: 0o700 });
  return pathEntry(bin, cleanup);
}

/** Resolve a system tool without starting a shell or inheriting the runner's PATH. */
export function systemTool(tool: string, systemRoot = '/'): string {
  const candidates = tool === 'node' ? [process.execPath] : [join(systemRoot, 'bin', tool), join(systemRoot, 'usr/bin', tool)];
  const executable = candidates.find((path) => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch { return false; }
  });
  if (!executable) throw new Error(`Missing executable for fixture tool ${tool}: tried ${candidates.join(', ')}`);
  return executable;
}

/** A fixtureBin's writable shims take precedence over just the system tools its script uses. */
export function fixtureToolPath(bin: string, names: readonly string[]): string {
  if (!isAbsolute(bin) || bin.includes(':')) throw new Error(`Expected one absolute PATH entry from fixtureBin, got ${bin}`);
  const tools = join(bin, 'tools');
  mkdirSync(tools);
  for (const name of names) {
    symlinkSync(systemTool(name), join(tools, name));
  }
  return [bin, tools].join(':');
}

/** Check the final options at the process boundary, including overrides on a single call. */
export function fixtureLauncher(root: string, home: string, path: string) {
  const base = realpathSync(root);
  function requirePrivate(dir: string) {
    const actual = realpathSync(dir);
    if (!isAbsolute(dir) || (actual !== base && !actual.startsWith(base + sep))) {
      throw new Error(`Expected a directory inside ${root}, got ${dir}`);
    }
  }
  requirePrivate(home);
  for (const dir of path.split(':')) requirePrivate(dir);
  return (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; encoding: 'utf8'; timeout?: number }) => {
    requirePrivate(options.cwd);
    return childProcess.spawnSync(command, args, checkedEnvironment(home, path, options));
  };
}

/** Tools for linking and uninstalling in a fixture. */
export function cliScriptPath(bin: string): string {
  return fixtureToolPath(bin, ['bash', 'basename', 'cat', 'chmod', 'cmp', 'cut', 'dirname', 'find', 'grep', 'head', 'id',
    'ln', 'ls', 'mkdir', 'mkfifo', 'mktemp', 'ps', 'readlink', 'rm', 'rmdir', 'sed', 'sort', 'tr', 'uname', 'wc']);
}

/**
 * Run container commands in the fixture home, with only its named tools on
 * PATH. `cleanup`, the list the fixture removes, is needed only for a home
 * whose path has a `:` (pathEntry).
 */
export function fixtureShell(home: string, tools: string[], systemRoot = '/', cleanup?: string[]) {
  const bin = join(home, 'bin');
  mkdirSync(bin);
  for (const tool of tools) {
    symlinkSync(systemTool(tool, systemRoot), join(bin, tool));
  }
  return { cwd: home, env: scriptEnv(home, pathEntry(bin, cleanup), { TMPDIR: home, NODE_V8_COVERAGE: '' }), timeout: 10_000 };
}

/**
 * A step that leaves half a node_modules and then hangs, as `npm ci` cut off
 * would; `started` appears once it is hanging. The hanging process writes
 * `started` itself, with Node's default action for every signal in place.
 *
 * Not `touch started; exec sleep 30` (HB-0505): a SIGINT sent once `started`
 * appeared could reach that bash before its exec, where bash only notes it
 * (a non-interactive bash catches SIGINT to wait for its child), and the
 * exec then dropped it. sleep never heard it and ran its 30 s: a test past
 * its timeout on CI, and 38 of 200 tries in a loop that sent SIGINT the
 * moment `started` appeared (0 of 200 this way). SIGTERM, which that bash
 * does not catch, always ended it.
 */
export function hangingStep(started: string): string {
  const js = `require("fs").writeFileSync(${JSON.stringify(started)}, ""); setTimeout(() => {}, 30000)`;
  return `#!/usr/bin/env bash\nmkdir -p node_modules/half-installed\nexec ${shellWord(process.execPath)} -e ${shellWord(js)}\n`;
}

/**
 * A folder of links to everything in /usr/bin and /bin but `names`, to put on
 * a script's PATH in their place: a machine without those commands (a Mac's
 * PATH with no `timeout`, HB-1208). Made in `dir`, which the caller removes;
 * given as one PATH entry (pathEntry, with `cleanup` for a link when `dir`
 * has a `:`).
 */
export function systemPathWithout(dir: string, names: string[], cleanup?: string[]): string {
  mkdirSync(dir, { recursive: true });
  for (const from of ['/usr/bin', '/bin']) {
    let entries: string[] = [];
    try { entries = readdirSync(from); } catch { continue; }
    for (const f of entries) {
      if (names.includes(f)) continue;
      try { symlinkSync(join(from, f), join(dir, f)); } catch { /* there already (/bin is often /usr/bin) */ }
    }
  }
  return pathEntry(dir, cleanup);
}

/**
 * One calendar day for every run of a script in a test: a `date` in `bin`
 * that answers `+%F` with `day` (today's when not given), and passes every
 * other call to the system's. backup-volumes.sh names its set by `date +%F`,
 * and a test that ran it twice either side of midnight had its two runs
 * write two sets, the second missing the first's archives (HB-1334).
 */
export function pinDay(bin: string, day?: string): string {
  const d = day ?? (() => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; })();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`pinDay: ${d} is not a day`);
  writeFileSync(join(bin, 'date'), `#!/usr/bin/env bash
[ "$*" = "+%F" ] && { echo ${d}; exit 0; }
for d in /usr/bin/date /bin/date; do [ -x "$d" ] && exec "$d" "$@"; done
exit 127
`, { mode: 0o755 });
  return d;
}

/** Reader inputs and outputs keep the same paths after the child changes cwd. */
export function readerHome(prefix: string): string {
  return mkdtempSync(resolve(tmpdir(), prefix));
}

/** Options for in-container Node readers run directly against a temporary fixture. */
export function readerOptions(home: string, inputs: Record<string, string> = {}) {
  return { cwd: home, env: scriptEnv(home, '', { TMPDIR: home, ...inputs, NODE_V8_COVERAGE: '' }), encoding: 'utf8' as const };
}

/**
 * A value as one word of shell source: single-quoted, so a space, `$HOME`,
 * `$(…)`, `$$` or a backtick in a folder's name is that name and nothing else
 * (HB-1771). For a fixture path that has to be inside the source; a path that
 * needs no place there is better named by a bare name (`putPath(source, from,
 * '.')`, run with the folder as the shell's cwd).
 */
export function shellWord(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * `source` with each `from` put as `to`, by a callback: a plain string
 * replacement reads `$$`, `$&` and `$'` in `to` as patterns, so a temp folder
 * named with one named another path (HB-1771).
 */
export function putPath(source: string, from: string, to: string): string {
  return source.replaceAll(from, () => to);
}

/** `text` as the literal it is inside a RegExp, for a fixture folder in an expected line. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
}
