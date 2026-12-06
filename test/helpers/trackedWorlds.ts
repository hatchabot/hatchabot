import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeWorld, type World } from '../support/world.js';

/**
 * A world (test/support/world.ts) that a file's afterEach closes: world() adds
 * each one to worlds, and tempDir() each folder to dirs. A file that uses
 * them closes them in its own afterEach:
 * `for (const w of worlds.splice(0)) await w.f.close();`.
 */

export const dirs: string[] = [];

export const worlds: World[] = [];

export const world = async () => { const w = await makeWorld(); worlds.push(w); return w; };

export const tempDir = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };
