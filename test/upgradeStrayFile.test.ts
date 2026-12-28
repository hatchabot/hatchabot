import { afterEach, expect, it, vi } from 'vitest';
import childProcess, { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathEntry, readerHome, scriptEnv, systemTool } from './helpers/scriptEnv.js';
import { checkoutFacts, doctorReport, type DoctorFacts } from '../src/doctor.js';

vi.setConfig({ testTimeout: 60_000 });

/**
 * HB-2191. A git install (a clone by hand, an Intel Mac, a Linux with no
 * bundle, or one from before bundles) with one file in its folder that is not
 * the release's. An upgrade refuses, rightly; but the installer's two
 * commands and the doctor's "git stash" leave such a file where it is, so the
 * next try was refused as well. Here a person does what each now says, to the
 * letter.
 */
const REAL_GIT = systemTool('git');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function world() {
  const root = readerHome('hb-stray-'); dirs.push(root);
  const home = join(root, 'home'); mkdirSync(join(home, 'tmp'), { recursive: true });
  const bin = join(root, 'bin'); mkdirSync(bin);
  const env = scriptEnv(home, `${pathEntry(bin)}:/usr/bin:/bin`);
  const git = (cwd: string, ...args: string[]) => execFileSync(REAL_GIT, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim();
  const src = join(root, 'src'); mkdirSync(join(src, 'scripts'), { recursive: true });
  git(src, 'init', '-q', '-b', 'main');
  for (const s of ['upgrade.sh', 'upgrade-helpers.sh', 'service-env.sh', 'release-target.sh']) writeFileSync(join(src, 'scripts', s), readFileSync(join('scripts', s)), { mode: 0o755 });
  writeFileSync(join(src, '.gitignore'), readFileSync('.gitignore')); // the release's own
  for (const [v, tag] of [['1.0.0', 'v1.0.0'], ['1.1.0', 'v1.1.0']] as const) {
    writeFileSync(join(src, 'package.json'), `{"name":"x","version":"${v}"}\n`);
    writeFileSync(join(src, 'channels.json'), `{"stable":"${tag}","beta":"${tag}"}\n`);
    git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', tag); git(src, 'tag', tag);
  }
  const origin = join(root, 'origin.git'); git(root, 'clone', '-q', '--bare', src, origin);
  const install = join(root, 'hatchabot'); git(root, 'clone', '-q', origin, install);
  git(install, 'checkout', '-q', 'v1.0.0');
  mkdirSync(join(install, 'node_modules')); writeFileSync(join(install, 'node_modules', 'marker'), 'deps');
  writeFileSync(join(bin, 'fake-restart'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  /** `hatchabot upgrade`, which is this script (src/cli.ts). */
  const upgrade = () => childProcess.spawnSync('bash', [join(install, 'scripts', 'upgrade.sh'), 'stable'], {
    cwd: home, encoding: 'utf8', env: { ...env, TMPDIR: join(home, 'tmp'), HATCHABOT_RESTART_CMD: 'fake-restart', HATCHABOT_UPGRADE_IMAGE: '0', HATCHABOT_INSTALL_CMD: 'true' },
  });
  // The CLI's `hatchabot upgrade` is that script.
  writeFileSync(join(bin, 'hatchabot'), `#!/usr/bin/env bash\n[ "$1" = upgrade ] && HATCHABOT_RESTART_CMD=fake-restart HATCHABOT_UPGRADE_IMAGE=0 HATCHABOT_INSTALL_CMD=true exec bash '${join(install, 'scripts', 'upgrade.sh')}' stable\n`, { mode: 0o755 });
  /** Typed in the person's home, never anywhere but on this made-up install. */
  const type = (command: string) => {
    expect(command).toContain(install);
    return childProcess.spawnSync('bash', ['-c', command], { cwd: home, encoding: 'utf8', env: { ...env, TMPDIR: join(home, 'tmp') } });
  };
  const doctor = () => doctorReport({ nodeVersion: 'v22.0.0', dockerCli: false, dockerDaemon: { ok: false }, envFile: { present: true, secretKey: true, password: true, authMode: 'accounts' },
    db: { path: 'x', present: true }, service: { manager: 'systemd', active: true }, controlPlane: { url: 'http://localhost:1', ok: true }, backups: { dir: 'x' },
    checkout: checkoutFacts(install, home) } as DoctorFacts).find((l) => l.text.startsWith('Checkout has local changes'));
  return { home, install, env, git, upgrade, type, doctor };
}
const RELEASE = (w: ReturnType<typeof world>) => w.git(w.install, 'describe', '--tags', '--exact-match');

const NOTE = 'notes on the kitchen.txt', EDIT = '{"edited":true}\n';
const stray = (w: ReturnType<typeof world>) => writeFileSync(join(w.install, NOTE), 'made-up note\n');
const edit = (w: ReturnType<typeof world>) => writeFileSync(join(w.install, 'package.json'), EDIT);
/** The upgrade went on, and nothing of the person's was lost on the way. */
const wentOn = (w: ReturnType<typeof world>, r: { status: number | null; stdout: string; stderr: string }, kept: { note?: boolean; edit?: boolean }) => {
  expect([r.status, RELEASE(w)], r.stdout + r.stderr).toEqual([0, 'v1.1.0']);
  expect(w.doctor()).toBeUndefined();
  if (kept.note) expect(readFileSync(join(w.home, NOTE), 'utf8')).toBe('made-up note\n');
  if (kept.edit) expect(w.git(w.install, 'stash', 'show', '-p')).toContain('"edited":true');
};
const command = (text: string, line: RegExp, w: ReturnType<typeof world>) => line.exec(text)![1]!.replace('$DIR', w.install).replace('<file>', `'${NOTE}'`);

it.each([
  ['a file of yours', { note: true }],
  ['a release file you edited', { edit: true }],
  ['both', { note: true, edit: true }],
])('%s in the folder: the doctor\'s one command clears it, keeps what is yours, and upgrades', (_what, kept: { note?: boolean; edit?: boolean }) => {
  const w = world();
  if (kept.note) stray(w);
  if (kept.edit) edit(w);
  expect(w.upgrade().status).toBe(2);
  wentOn(w, w.type(w.doctor()!.fix!.split('   (')[0]!), kept);
});

it('the upgrade\'s own words, for both', () => {
  const w = world(); stray(w); edit(w);
  const { stdout } = w.upgrade();
  expect(w.type(command(stdout, /Move it out: +(mv .+)/, w)).status).toBe(0);
  expect(w.type(command(stdout, /Put the edits aside: +(git .+)/, w)).status).toBe(0);
  wentOn(w, w.upgrade(), { note: true, edit: true });
});

it.each([['Keep the edits', { note: true, edit: true }], ['Discard the edits', { note: true }]])('the installer\'s own words, for both ("%s")', (label, kept) => {
  const said = readFileSync('install.sh', 'utf8');
  const w = world(); stray(w); edit(w);
  expect(w.type(command(said, /Move it out: +(mv .+)/, w)).status).toBe(0);
  expect(w.type(command(said, new RegExp(`${label}: +(cd .+)`), w)).status).toBe(0);
  wentOn(w, w.upgrade(), kept);
});

it.each(['.DS_Store', `${'.env'}~`])('%s, which a Mac\'s Finder or an editor leaves by itself, stops nothing', (file) => {
  const w = world();
  writeFileSync(join(w.install, file), 'made up\n');
  expect(w.doctor()).toBeUndefined();
  const r = w.upgrade();
  expect([r.status, RELEASE(w)], r.stdout + r.stderr).toEqual([0, 'v1.1.0']);
});
