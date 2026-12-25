import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import { USAGE_READER_SCRIPT } from '../../src/orchestrator/usage/usage.js';
import { readerHome, readerOptions } from './scriptEnv.js';

/** How the reader child says it was asked for a path outside its fixture: one line on stderr each. */
const OUTSIDE = 'hb-fixture-outside ';

/**
 * Prepended to the reader in its child: every path the child's fs is given, by
 * the reader or by what the test puts before it, is the fixture's, or it is
 * refused (EACCES) and said on stderr before the file system is asked. A
 * fallback that read a system OpenClaw's package.json after the fixture's
 * empty list passed wherever that file was missing (ENOENT, as on CI): asked
 * for at all, it is said here (HB-1706).
 */
function fixtureOnly(home: string): string {
  return `{
  const fs = require("fs"), path = require("path"), home = ${JSON.stringify(home)};
  const inside = (p) => { const r = path.resolve(p); return r === home || r.startsWith(home + path.sep); };
  const pathArgs = { renameSync: 2, copyFileSync: 2, cpSync: 2, linkSync: 2, symlinkSync: 2 };
  const names = ["readFileSync", "existsSync", "statSync", "lstatSync", "readdirSync", "opendirSync", "openSync", "accessSync",
    "realpathSync", "readlinkSync", "mkdirSync", "writeFileSync", "appendFileSync", "renameSync", "unlinkSync", "rmSync",
    "rmdirSync", "copyFileSync", "cpSync", "linkSync", "symlinkSync", "createReadStream", "createWriteStream"];
  const writeSync = fs.writeSync;
  for (const name of names) {
    const real = fs[name];
    if (typeof real !== "function") continue;
    fs[name] = function (...args) {
      for (const p of args.slice(0, pathArgs[name] || 1)) {
        if (typeof p !== "string" && !Buffer.isBuffer(p) && !(p instanceof URL)) continue;
        const asked = p instanceof URL ? p.pathname : String(p);
        if (inside(asked)) continue;
        writeSync(2, ${JSON.stringify(OUTSIDE)} + JSON.stringify(asked) + "\\n");
        throw Object.assign(new Error("EACCES: outside the fixture: " + asked), { code: "EACCES" });
      }
      return real.apply(this, args);
    };
  }
}
`;
}

/**
 * The usage reader run once in its confined child (home is the fixture, root its agents folder): the folder put in by a callback
 * (a `$$` in a temp folder's name is no pattern), the system OpenClaw lookup replaced, a built environment, and every path outside
 * the fixture the child's fs is given refused and said (HB-1706). `before` runs ahead of the reader in the child.
 */
export function runUsageReader(home: string, root: string, { before = '', fixturePackage = false } = {}) {
  const packages = fixturePackage ? [join(home, 'package.json')] : [];
  const lookup = `const OC_PACKAGE = ${JSON.stringify(packages)};`;
  const script = USAGE_READER_SCRIPT.replace('"/home/node/.openclaw/agents"', () => JSON.stringify(root))
    .replace(/const OC_PACKAGE = \[[^\]]*\];/, () => lookup);
  expect(script).toContain(JSON.stringify(root));
  expect(script).toContain(lookup);
  // Bounded: a reader held by what it opened (a FIFO, HB-2012) fails its test with ETIMEDOUT instead of holding the run.
  const r = spawnSync(process.execPath, ['--no-warnings', '-e', `${fixtureOnly(home)}${before}\n${script}`], { ...readerOptions(home), timeout: 30_000 });
  if (r.error) throw r.error;
  const outside = r.stderr.split('\n').filter((l) => l.startsWith(OUTSIDE)).map((l) => JSON.parse(l.slice(OUTSIDE.length)) as string);
  expect(outside, 'what the reader asked for outside its fixture').toEqual([]);
  return { code: r.status, out: r.status === 0 ? JSON.parse(r.stdout) : undefined, stderr: r.stderr };
}

export function usageReaderFixture() {
  const home = readerHome('hb-usage-');
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'agents');
  mkdirSync(root);
  const read = (options: { before?: string; fixturePackage?: boolean } = {}) => runUsageReader(home, root, options);
  return { home, root, read };
}

export function runReader(build: (root: string) => void) {
  const { root, read } = usageReaderFixture();
  build(root);
  return read();
}
