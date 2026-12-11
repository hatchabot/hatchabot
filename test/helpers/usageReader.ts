import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import { USAGE_READER_SCRIPT } from '../../src/orchestrator/usage/usage.js';
import { readerHome, readerOptions } from './scriptEnv.js';

export function usageReaderFixture() {
  const home = readerHome('hb-usage-');
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'agents');
  mkdirSync(root);
  function read({ before = '', fixturePackage = false } = {}) {
    const packages = fixturePackage ? [join(home, 'package.json')] : [];
    const lookup = `const OC_PACKAGE = ${JSON.stringify(packages)};`;
    const script = USAGE_READER_SCRIPT.replace('"/home/node/.openclaw/agents"', JSON.stringify(root))
      .replace(/const OC_PACKAGE = \[[^\]]*\];/, lookup);
    expect(script).toContain(JSON.stringify(root));
    expect(script).toContain(lookup);
    const r = spawnSync(process.execPath, ['--no-warnings', '-e', before + '\n' + script], readerOptions(home));
    if (r.error) throw r.error;
    return { code: r.status, out: r.status === 0 ? JSON.parse(r.stdout) : undefined, stderr: r.stderr };
  }
  return { home, root, read };
}

export function runReader(build: (root: string) => void) {
  const { root, read } = usageReaderFixture();
  build(root);
  return read();
}
