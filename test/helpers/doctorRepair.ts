import { copyFileSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { shellWord } from './scriptEnv.js';

/** doctor locates its settings beside the CLI source, regardless of the caller's cwd. */
export function installFixtureDoctor(repo: string, bin: string) {
  mkdirSync(join(repo, 'src'));
  for (const name of readdirSync('src')) {
    const target = join(repo, 'src', name);
    if (name === 'cli.ts') copyFileSync(join('src', name), target);
    else symlinkSync(resolve('src', name), target);
  }
  symlinkSync(resolve('node_modules'), join(repo, 'node_modules'));
  writeFileSync(join(repo, 'package.json'), '{"type":"module"}');
  const entry = join(repo, 'src/cli.ts');
  const loader = resolve('node_modules/tsx/dist/loader.mjs');
  writeFileSync(join(bin, 'hatchabot'), `#!/bin/sh\nexec ${shellWord(process.execPath)} --import ${shellWord(loader)} ${shellWord(entry)} "$@"\n`, { mode: 0o755 });
}
