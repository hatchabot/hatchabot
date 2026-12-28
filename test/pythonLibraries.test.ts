import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renderSeedScript } from '../src/openclaw/seedScript.js';
import { installConventionsSection } from '../src/openclaw/workspace.js';
import { fixtureShell } from './helpers/scriptEnv.js';

/**
 * A Python library an agent installs the way its AGENTS.md tells it to, into
 * ~/.openclaw/pylibs, is found by what it runs (HB-2201). A build's seed is
 * run up to its first OpenClaw step, and a container's start through the
 * image's own entrypoint, in a made-up home with this machine's Python.
 */
const ENTRYPOINT = join(import.meta.dirname, '..', 'docker', 'entrypoint.sh');
const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

const seed = renderSeedScript({ files: {}, configPatch: { agentId: 'garden-helper', authMode: 'api-key' } }, '/seed').script;
const setup = seed.slice(0, seed.indexOf('\nhb_already()'));

function agent(tools = ['bash', 'cat', 'grep', 'mkdir', 'python3']) {
  const home = mkdtempSync(join(tmpdir(), 'hb-pylibs-'));
  made.push(home);
  const shell = fixtureShell(home, tools);
  mkdirSync(join(home, '.openclaw'));
  const run = (args: string[]) => {
    const r = spawnSync('bash', args, { encoding: 'utf8', ...shell, timeout: 30_000 });
    return { said: r.stdout.trim(), error: r.stderr.trim().split('\n').pop() ?? '' };
  };
  return {
    home,
    /** What a build does to the volume first. */
    build: () => expect(run(['-c', `${setup}\necho the seed goes on`])).toEqual({ said: 'the seed goes on', error: '' }),
    /** One start of the container, and what its gateway runs. */
    container: (runs: string) => run([ENTRYPOINT, 'bash', '-c', runs]),
    /** Python's own user folder in this home. */
    site: () => run(['-c', `python3 -Ic 'import site; print(site.getusersitepackages())'`]).said,
  };
}

/** `pip install --target ~/.openclaw/pylibs plants`, without the network. */
const INSTALL = 'mkdir -p ~/.openclaw/pylibs && echo "water = lambda: print(\'watered\')" > ~/.openclaw/pylibs/plants.py';
/** A script that uses it: a scheduled shell-command task has the gateway's own environment… */
const TASK = 'python3 -c "import plants; plants.water()"';
/** …and OpenClaw takes PYTHONPATH out of the environment of a command the agent runs. */
const COMMAND = `unset PYTHONPATH; ${TASK}`;
const WATERED = { said: 'watered', error: '' };

describe('a Python library in ~/.openclaw/pylibs (HB-2201)', () => {
  it('is found at once, with no restart, by the agent’s own command and by a scheduled task', () => {
    const a = agent();
    a.build();
    expect(a.container(`${INSTALL} && ${TASK}`)).toEqual(WATERED);
    const b = agent();
    b.build();
    expect(b.container(`${INSTALL} && ${COMMAND}`)).toEqual(WATERED);
  });

  it('is found after a restart, and one installed before this release after the next rebuild', () => {
    const a = agent();
    a.container(INSTALL);
    expect(a.container(COMMAND).error).toContain("No module named 'plants'");
    a.build();
    expect(a.container(COMMAND)).toEqual(WATERED);
    expect(a.container(TASK)).toEqual(WATERED);
  });

  it('is named in a file of Hatchabot’s own, written once: what the agent keeps beside it, or changed in it, stays', () => {
    const a = agent();
    a.build();
    const site = a.site(), own = join(site, 'garden.pth'), ours = join(site, 'hatchabot-pylibs.pth');
    expect(readFileSync(ours, 'utf8')).toBe(`${join(a.home, '.openclaw/pylibs')}\n`);
    writeFileSync(own, `${join(a.home, 'garden')}\n`);
    a.build();
    expect(readFileSync(ours, 'utf8')).toBe(`${join(a.home, '.openclaw/pylibs')}\n`);
    writeFileSync(ours, '# not wanted\n');
    a.build();
    expect(readdirSync(site).sort()).toEqual(['garden.pth', 'hatchabot-pylibs.pth']);
    expect([own, ours].map((f) => readFileSync(f, 'utf8'))).toEqual([`${join(a.home, 'garden')}\n`, '# not wanted\n']);
  });

  it('never stops a build: no Python in the image, a folder that cannot be written, code of the agent’s in it', () => {
    const none = agent(['bash', 'cat', 'grep', 'mkdir']);
    none.build();
    expect(existsSync(join(none.home, '.local/lib'))).toBe(false);
    const blocked = agent();
    mkdirSync(join(blocked.home, '.local'));
    writeFileSync(join(blocked.home, '.local/lib'), '');
    blocked.build();
    const code = agent();
    mkdirSync(code.site(), { recursive: true });
    writeFileSync(join(code.site(), 'stop.pth'), 'import sys; print("this must not run"); sys.exit(3)\n');
    code.build();
    expect(existsSync(join(code.site(), 'hatchabot-pylibs.pth'))).toBe(true);
  });

  it('is what AGENTS.md says of it, with no word of PYTHONPATH', () => {
    const text = installConventionsSection();
    expect(text).toMatch(/pip install --target ~\/\.openclaw\/pylibs <pkg>`\s+\(Python looks in that directory by itself\)/);
    expect(text).not.toContain('PYTHONPATH');
  });
});
