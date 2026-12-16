import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixtureBin, fixtureLauncher, fixtureToolPath, readerHome, scriptEnv, systemTool } from './helpers/scriptEnv.js';

/**
 * .gitleaks.toml (the CI "secrets" job): the default rules and no allowlist.
 * The publisher's gate scans every published file with gitleaks' default rules
 * and ignores this file, so an allowed value would pass CI and then block the
 * release (v2.164.0, 2026-10-17); before that, a word-list allowlist hid
 * real-looking values (audit issue #42, 2026-10-09). The behaviour itself is
 * checked by scripts/gitleaks-regression.sh, which CI runs with the pinned
 * binary; here it runs too when a gitleaks binary is on hand (HB_GITLEAKS, or
 * on PATH).
 */
const ROOT = join(__dirname, '..');
const config = readFileSync(join(ROOT, '.gitleaks.toml'), 'utf8');
const settings = config.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
const regression = join(ROOT, 'scripts', 'gitleaks-regression.sh');

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0).reverse()) rmSync(dir, { recursive: true, force: true });
});

function scannerFixture() {
  const home = readerHome('hb-gitleaks-');
  cleanup.push(home);
  const bin = fixtureBin(home, cleanup);
  // tr, head and seq let the pre-fix generator run for the regression comparison.
  const path = fixtureToolPath(bin, ['bash', 'basename', 'dirname', 'mktemp', 'rm', 'mkdir', 'base64', 'cut',
    'tail', 'sed', 'sort', 'grep', 'cp', 'python3', 'tr', 'head', 'seq']);
  const launch = fixtureLauncher(home, home, path);
  const run = (scanner: string, extra: Record<string, string> = {}) => launch('bash', [regression, scanner], {
    cwd: home, env: scriptEnv(home, path, { TMPDIR: home, ...extra }), encoding: 'utf8', timeout: 10_000,
  });
  return { home, bin, run };
}

describe('.gitleaks.toml', () => {
  it('is the default rules and nothing else: no allowlist, no rule of its own', () => {
    expect(settings).toEqual(['[extend]', 'useDefault = true']);
  });

  it('each shuffle changes the scanner inputs and keeps 4.5 bits per character', () => {
    const { home, bin, run } = scannerFixture();
    const inspect = join(home, 'inspect');
    writeFileSync(inspect, '#!/bin/sh\nset -eu\ncp src/* test/madeup.test.ts "$HOME/"\nexit 42\n', { mode: 0o700 });
    // Choose the permutation at the randomness boundary. The shell still feeds its
    // own Python program to stdin and writes the assignments seen by the scanner.
    writeFileSync(join(bin, 'python3'), `#!${systemTool('python3')} -I
import os, random, sys
def shuffle(self, letters):
    letters.sort(reverse=os.environ["ORDER"] == "descending")
random.SystemRandom.shuffle = shuffle
exec(sys.stdin.read())
`, { mode: 0o700 });
    const inputs = (order: string) => {
      const result = run(inspect, { ORDER: order });
      expect(result.status, result.stderr).toBe(42);
      return ['example-settings.ts', 'fake-env.sh', 'madeup.test.ts'].map(file => {
        const value = /["']([^"']*)["']/.exec(readFileSync(join(home, file), 'utf8'))?.[1] ?? '';
        expect(/^(?:[a-z][0-9]){16}$/i.test(value), file).toBe(true);
        const letters = value.replace(/[0-9]/g, ''), digits = value.replace(/[a-z]/gi, '');
        expect(new Set(digits).size, file).toBe(8);
        expect([...new Set(digits)].map(digit => digits.split(digit).length - 1), file).toEqual(Array(8).fill(2));
        expect(new Set(letters).size, file).toBe(16);
        return value;
      });
    };
    const first = inputs('ascending'), second = inputs('descending');
    for (const [i, value] of first.entries()) expect(value !== second[i], 'the shuffle changes each assignment').toBe(true);
  });

  const bin = process.env.HB_GITLEAKS || (spawnSync('sh', ['-c', 'command -v gitleaks'], { encoding: 'utf8' }).stdout.trim() || '');
  it.skipIf(!bin)('reports ordinary values whatever they are called, and the old sample values wherever they are', () => {
    const { run } = scannerFixture();
    const r = run(resolve(bin));
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });
});
