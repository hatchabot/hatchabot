import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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

/** Run container commands in the fixture home, with only its named tools on PATH. */
export function fixtureShell(home: string, tools: string[], systemRoot = '/') {
  const bin = join(home, 'bin');
  mkdirSync(bin);
  for (const tool of tools) {
    const candidates = tool === 'node' ? [process.execPath] : [join(systemRoot, 'bin', tool), join(systemRoot, 'usr/bin', tool)];
    const executable = candidates.find((path) => {
      try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
      } catch { return false; }
    });
    if (!executable) throw new Error(`Missing executable for fixture tool ${tool}: tried ${candidates.join(', ')}`);
    symlinkSync(executable, join(bin, tool));
  }
  return { cwd: home, env: scriptEnv(home, bin, { TMPDIR: home }), timeout: 10_000 };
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
  return `#!/usr/bin/env bash\nmkdir -p node_modules/half-installed\nexec ${JSON.stringify(process.execPath)} -e '${js}'\n`;
}

/**
 * A folder of links to everything in /usr/bin and /bin but `names`, to put on
 * a script's PATH in their place: a machine without those commands (a Mac's
 * PATH with no `timeout`, HB-1208). Made in `dir`, which the caller removes.
 */
export function systemPathWithout(dir: string, names: string[]): string {
  mkdirSync(dir, { recursive: true });
  for (const from of ['/usr/bin', '/bin']) {
    let entries: string[] = [];
    try { entries = readdirSync(from); } catch { continue; }
    for (const f of entries) {
      if (names.includes(f)) continue;
      try { symlinkSync(join(from, f), join(dir, f)); } catch { /* there already (/bin is often /usr/bin) */ }
    }
  }
  return dir;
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
