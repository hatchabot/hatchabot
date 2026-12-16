import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
// @ts-expect-error the dependency-free Node tool is a plain script module
import { embedEngine, inspectedEngine, pickPlugin, satisfies } from '../scripts/runtime-pins.mjs';
import { buildRelease } from '../src/openclaw/releaseLabel.mjs';
import { expectedBuild, releaseLabels } from './fixtures/openclawReleases.js';
import { copyCoreLiveHelpers, copyRuntimePins } from './helpers/runtimePinsFixture.js';
import { fixtureBin, readerHome, sandboxedScript, scriptEnv, systemTool } from './helpers/scriptEnv.js';

it('chooses the candidate engine only for concrete build releases', () => {
  for (const { label, engine } of releaseLabels) expect(embedEngine(label), label).toBe(engine);
  for (const row of releaseLabels) {
    expect(buildRelease(row.label, 'v2026.7.1'), row.label).toBe(expectedBuild(row, '2026.7.1', 'baked').release);
  }
  expect(pickPlugin('v2026.8.0-1', ['2026.7.9', '2026.8.0', '2026.8.0-rc.1', '2026.9.1'])).toBe('2026.8.0');
  expect(satisfies('v24.16.1', '>=24.16.0 <25')).toBe(true);
  expect(satisfies('v25.1.0', '>=24.16.0 <25')).toBe(false);
});

it('checks the installed engine against the release while keeping historical lite images', () => {
  for (const label of ['', '<no value>', 'baked']) {
    expect(inspectedEngine('v2026.10.1', label)).toBeUndefined();
    expect(inspectedEngine('2026.7.1', label)).toBe('baked');
  }
  expect(inspectedEngine('2026.7.1', 'none')).toBe('none');
  expect(inspectedEngine('2026.10.1', 'none')).toBe('none');
});

it('the pin tool and image build agree with the candidate route, and the gate reads the seed layout', () => {
  const root = readerHome('hb-candidate-labels-');
  const dirs = [root];
  try {
    const bin = fixtureBin(root, dirs);
    for (const tool of ['bash', 'dirname', 'od', 'tr', 'date', 'grep', 'sed', 'sort', 'tail', 'head']) {
      symlinkSync(systemTool(tool), join(bin, tool));
    }
    const options = { cwd: root, env: scriptEnv(root, bin, { TMPDIR: root }), timeout: 10_000 };
    const scripts = join(root, 'scripts');
    mkdirSync(scripts);
    mkdirSync(join(root, 'docker'));
    writeFileSync(join(root, 'docker', 'Dockerfile.runtime'), 'ARG OPENCLAW_VERSION=v2026.9.8\nARG CHANNEL_PLUGIN_VERSION=2026.9.8\n');
    copyRuntimePins(root);
    for (const script of ['candidate-gate.sh', 'build-runtime-image.sh']) copyFileSync(join('scripts', script), join(scripts, script));
    const privateBin = join(root, '.node', 'bin');
    mkdirSync(privateBin, { recursive: true });
    symlinkSync(process.execPath, join(privateBin, 'node'));
    copyFileSync('scripts/gateway-tool.cjs', join(scripts, 'gateway-tool.cjs'));
    copyCoreLiveHelpers(root);
    const workflow = readFileSync('.github/workflows/runtime-image-build.yml', 'utf8');
    const step = workflow.split('      - id: ver\n')[1]!.split('      - ')[0]!.split('        run: |\n')[1]!;
    const output = join(root, 'outputs');
    const ci = (asked: string, release: string) => {
      writeFileSync(output, '');
      return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step], { ...options, encoding: 'utf8',
        env: { ...options.env, PATH: privateBin + ':' + bin, ASKED: asked, RELEASE: release, GITHUB_OUTPUT: output } });
    };
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho "[]"\n', { mode: 0o700 });
    const lookups = join(root, 'lookups');
    writeFileSync(join(bin, 'docker'), `#!/bin/sh
case "$1 $2" in
  "image inspect") case "$*" in *openclaw-version*) echo "$LABEL";; *embed-engine*) echo "$ENGINE";; esac ;;
  "ps --format") echo hatchabot-fixture-fixture1 ;;
  "inspect hatchabot-fixture-fixture1") echo fixture:candidate ;;
  "exec hatchabot-fixture-fixture1") case "$5" in
    "openclaw config get "*) set -f; set -- $5; echo "$4" >> "$LOOKUPS"; echo openai-compatible ;;
    *) echo '{}' ;;
  esac ;;
esac
`, { mode: 0o700 });
    writeFileSync(join(bin, 'hatchabot'), `#!/bin/sh
case "$1" in
  embedder) echo 'embedding: an external server is used — http://search.example.invalid' ;;
  create) echo 'created-id fixture1' ;;
  list) echo '[{"id":"fixture1","slug":"fixture"}]' ;;
  image) echo 'already runs that image' ;;
esac
`, { mode: 0o700 });
    for (const row of releaseLabels) {
      const { label, memory } = row;
      const { release, engine } = expectedBuild(row, '2026.9.8', 'none');
      const pins = spawnSync(process.execPath, [join(scripts, 'runtime-pins.mjs'), 'embed-engine', label], { ...options, encoding: 'utf8' });
      expect(pins.status, label).toBe(row.engine ? 0 : 1);
      expect(pins.stdout.trim(), label).toBe(row.engine ?? '');

      const build = spawnSync('bash', [join(scripts, 'build-runtime-image.sh')], {
        ...options, encoding: 'utf8', env: { ...options.env, DRYRUN: '1', OPENCLAW_VERSION: label },
      });
      expect(build.status, label + build.stderr).toBe(release ? 0 : 1);
      if (release) expect(build.stdout).toContain('hatchabot-runtime:' + release + ' (OpenClaw ' + release + ', engine ' + engine + ')');

      const selected = ci(label, '');
      expect(selected.status, label + selected.stderr).toBe(release ? 0 : 1);
      if (release) expect(readFileSync(output, 'utf8').split('\n')).toEqual(expect.arrayContaining(['version=' + release, 'engine=' + engine]));

      writeFileSync(lookups, '');
      const gate = spawnSync('bash', [sandboxedScript(join(scripts, 'candidate-gate.sh')), 'fixture:candidate'], {
        ...options, encoding: 'utf8', env: { ...options.env, LABEL: label, ENGINE: engine ?? 'none', LOOKUPS: lookups },
      });
      expect(gate.stdout, label + gate.stderr).toContain('memory keys under ' + memory + '\n');
      expect(readFileSync(lookups, 'utf8').trim(), label).toBe(memory + '.provider');
    }
    expect(ci('', '2.1.0').status).toBe(0);
    expect(readFileSync(output, 'utf8')).toContain('version=2026.9.8\n');
  } finally { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); }
}, 120_000);
