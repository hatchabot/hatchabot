import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

/**
 * The folder this test process makes its fixtures in, as one PATH entry
 * (HB-1915): absolute, and with no `:` in its path. Under a TMPDIR such as
 * /tmp/hb:tmp every fixture's folder split in two on a PATH, and its shims
 * were not found; a relative one named another folder from another cwd.
 *
 * `current` resolved, when it has no `:`. Otherwise a new folder (`make`,
 * mkdtemp's) in the nearest folder above it whose path has none, which the
 * caller removes (`made`). Runs first in every test process (vitest.config.ts
 * setupFiles); test/helpers/scriptEnv.ts's pathEntry refuses a folder with a
 * `:` and one outside this folder.
 */
export function ownTempFolder(current: string, make = (parent: string) => mkdtempSync(join(parent, 'hb-tests-'))): { folder: string; made: boolean } {
  const absolute = resolve(current);
  if (!absolute.includes(':')) return { folder: absolute, made: false };
  let parent: string = sep;
  for (const part of absolute.split(sep).slice(1)) {
    if (part.includes(':')) break;
    parent = join(parent, part);
  }
  return { folder: make(parent), made: true };
}

const own = ownTempFolder(tmpdir());
if (own.folder !== tmpdir()) process.env.TMPDIR = own.folder;
if (own.made) process.once('exit', () => rmSync(own.folder, { recursive: true, force: true }));
