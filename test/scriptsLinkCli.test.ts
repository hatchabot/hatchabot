import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathEntry, cliScriptPath, fixtureBin, readerHome, scriptEnv, shellWord } from './helpers/scriptEnv.js';

// Every test here runs real shell scripts in a sandbox; vitest's 5 s was not
// enough under load on the self-hosted runner (2026-10-23).
vi.setConfig({ testTimeout: 30_000 });

/**
 * scripts/link-cli.sh on a bundle install, in a sandbox: a temp HOME (the
 * launchers go in its ~/.local/bin), a made-up bundle whose Node only prints
 * what it was asked to run, and a private PATH of shims and individual system tools.
 */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const shim = (dir: string, name: string, body: string) => writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });

function bundle(folder = 'hatchabot', homeName = 'home', onPath = true) {
  const root = readerHome('hb-link-cli-'); dirs.push(root);
  const bin = fixtureBin(root, dirs);
  // Use the colon-free alias for either path unless the case explicitly requests a colon.
  const home = join(bin, homeName), app = join(bin, 'checkouts', folder), launchers = join(home, '.local', 'bin');
  for (const d of [join(app, 'scripts'), join(app, '.node', 'bin'), join(app, 'bin'), launchers]) mkdirSync(d, { recursive: true });
  writeFileSync(join(app, 'BUNDLE.json'), '{"tag":"v1.0.0","platform":"linux-x64"}\n');
  shim(join(app, '.node', 'bin'), 'node', `if [ "$1" = -e ]; then exec ${shellWord(process.execPath)} "$@"; fi\nprintf "%s\\n" "$@"; if [ "\${2:-}" = doctor ]; then printf %s "$PATH" > "$HOME/doctor-path"; fi`);
  writeFileSync(join(app, 'bin', 'hatchabot.mjs'), '// a made-up CLI\n');
  for (const f of ['link-cli.sh', 'uninstall.sh', 'cli-launcher.sh', 'backup-owner.sh', 'service-env.sh']) writeFileSync(join(app, 'scripts', f), readFileSync(join('scripts', f)), { mode: 0o755 });
  for (const t of ['systemctl', 'docker', 'npm', 'launchctl']) shim(bin, t, 'exit 0');
  const path = [...(onPath ? [pathEntry(launchers)] : []), cliScriptPath(bin)].join(':');
  const options = { cwd: home, encoding: 'utf8' as const, input: '', env: scriptEnv(home, path, { TMPDIR: home, SHELL: '/bin/bash' }) };
  const run = (script: string, ...args: string[]) => spawnSync('bash', [join(app, 'scripts', script), ...args], options);
  const expectLauncher = (name: string) => {
    const args = ['two words', '$HOME', ''];
    const cli = spawnSync(join(launchers, name), args, options);
    expect(cli.status, name + cli.stderr).toBe(0);
    expect(cli.stdout).toBe([join(app, 'bin', 'hatchabot.mjs'), ...args, ''].join('\n'));
  };
  return { root, bin, home, app, launchers, options, run, expectLauncher };
}

// The migration writes its directory as a literal inside a double-quoted cd.
function migratedLauncher(dir: string) {
  const quoted = dir.replace(/[\\"$`]/g, (c) => '\\' + c);
  return `#!/usr/bin/env bash\ncd "${quoted}" && exec node_modules/.bin/tsx src/cli.ts "$@"\n`;
}

// Frozen stdout templates from v2.132.0 scripts/link-cli.sh and migrate-rename-host.sh.
// Both used the raw checkout bytes. The migration also made an absolute symlink.
function releasedLauncher(kind: 'bundle' | 'migration', checkout: string, name = 'hatchabot') {
  return readFileSync(join('test/fixtures/cli-launchers', kind + '-v2.132.0'), 'utf8')
    .replace('@NAME@', name).replaceAll('@CHECKOUT@', () => checkout);
}

describe('scripts/link-cli.sh on a bundle install', () => {
  it('replaces a link left by a native install instead of writing through it (audit #038)', () => {
    const b = bundle();
    // An npm-linked native checkout's command, and hbt linked through it.
    const old = join(b.root, 'old-native', 'bin'); mkdirSync(old, { recursive: true });
    const oldCli = join(old, 'hatchabot.mjs'), source = '#!/usr/bin/env node\nconsole.log("the old CLI");\n';
    writeFileSync(join(old, '..', 'package.json'), '{"name":"hatchabot"}');
    writeFileSync(oldCli, source, { mode: 0o755 });
    symlinkSync(oldCli, join(b.launchers, 'hatchabot'));
    symlinkSync(join(b.launchers, 'hatchabot'), join(b.launchers, 'hbt'));
    const r = b.run('link-cli.sh', '--no-doctor');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(oldCli, 'utf8')).toBe(source); // the other install is untouched
    for (const name of ['hatchabot', 'hbt']) {
      const l = join(b.launchers, name);
      expect(lstatSync(l).isSymbolicLink(), name).toBe(false);
      b.expectLauncher(name);
    }
  });

  it.each(['launcher', 'symlink'])('uninstall finds this install in a shell-quoted folder with hbt as a %s (audit #039)', (kind) => {
    const b = bundle('bundle$HOME `x` "q"');
    const r = b.run('link-cli.sh', '--no-doctor');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const name of ['hatchabot', 'hbt']) b.expectLauncher(name);
    // An hbt symlink left pointing to the full-name launcher belongs to this install too.
    if (kind === 'symlink') {
      rmSync(join(b.launchers, 'hbt'));
      symlinkSync(join(b.launchers, 'hatchabot'), join(b.launchers, 'hbt'));
    }
    const u = b.run('uninstall.sh', '--yes');
    expect(u.status, u.stdout + u.stderr).toBe(0);
    expect(existsSync(join(b.launchers, 'hatchabot'))).toBe(false);
    expect(lstatSync(join(b.launchers, 'hbt'), { throwIfNoEntry: false })).toBeUndefined();
  });
});

describe('uninstall launcher ownership', () => {
  it.each(['comment', 'overlap', 'dangling'] as const)('keeps and reports the %s case', (kind) => {
    const b = bundle();
    const at = join(b.launchers, kind === 'overlap' ? 'hatchabot' : 'hbt');
    const target = join(b.root, 'wrapper');
    if (kind === 'dangling') {
      const cli = join(b.app, 'bin', 'hatchabot.mjs');
      rmSync(cli);
      symlinkSync(cli, at);
    } else if (kind === 'overlap') {
      // Have the actual linker write the other checkout's launchers, under the same HOME.
      const other = join(b.root, 'copy"') + b.app;
      cpSync(b.app, other, { recursive: true });
      const link = spawnSync('bash', [join(other, 'scripts', 'link-cli.sh'), '--no-doctor'], b.options);
      expect(link.status, link.stdout + link.stderr).toBe(0);
    } else {
      const quoted = b.app.replace(/[\\"$`]/g, (c) => '\\' + c);
      writeFileSync(target, `#!/bin/sh\n# documentation: "${quoted}/bin/hatchabot.mjs"\nexit 0\n`, { mode: 0o755 });
      symlinkSync(target, at);
    }
    const before = kind === 'dangling' ? null : readFileSync(at);
    const r = b.run('uninstall.sh', '--yes');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lstatSync(at).isSymbolicLink()).toBe(kind !== 'overlap');
    if (before) expect(readFileSync(at)).toEqual(before);
    expect(r.stdout).toContain(`kept ${at}`);
  });

  it.each(['relink', 'uninstall'])('%s recognizes the raw v2.132.0 bundle launcher', (operation) => {
    const b = bundle('app\\q');
    for (const name of ['hatchabot', 'hbt']) {
      writeFileSync(join(b.launchers, name), releasedLauncher('bundle', b.app, name), { mode: 0o755 });
    }
    const r = operation === 'relink' ? b.run('link-cli.sh', '--no-doctor') : b.run('uninstall.sh', '--yes');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const name of ['hatchabot', 'hbt']) {
      if (operation === 'relink') b.expectLauncher(name);
      else expect(lstatSync(join(b.launchers, name), { throwIfNoEntry: false })).toBeUndefined();
    }
  });

  it.each([false, true])('checks an old bundle’s raw alias before uninstall (retargeted %s)', (retarget) => {
    const b = bundle();
    // A literal historical shell word, even when TMPDIR itself has a dollar expression.
    const root = mkdtempSync('/tmp/hb-legacy-alias-');
    dirs.push(root);
    const alias = join(root, 'current\\q');
    symlinkSync(b.app, alias);
    const file = join(b.launchers, 'hatchabot');
    writeFileSync(file, releasedLauncher('bundle', alias), { mode: 0o755 });
    if (retarget) {
      rmSync(alias);
      symlinkSync(b.home, alias);
    }
    const r = b.run('uninstall.sh', '--yes');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(Boolean(lstatSync(file, { throwIfNoEntry: false }))).toBe(retarget);
    if (retarget) expect(r.stdout).toContain('kept ' + file);
  });

  it('keeps and reports a migration symlink whose full-name target belongs to another install', () => {
    const b = bundle();
    const full = join(b.launchers, 'hatchabot'), old = join(b.launchers, 'agentclaw');
    const dir = join(b.home, 'hatchabot-prod');
    mkdirSync(dir);
    writeFileSync(full, releasedLauncher('migration', dir));
    symlinkSync(full, old);
    const r = b.run('uninstall.sh', '--yes');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readlinkSync(old)).toBe(full);
    expect(readFileSync(full, 'utf8')).toBe(releasedLauncher('migration', dir));
    for (const file of [full, old]) expect(r.stdout).toContain('kept ' + file);
  });

  it.each(['native', 'relinked'])('removes both released migration entries on a %s install', (kind) => {
    const b = bundle('app', 'home\\q');
    const checkout = join(b.home, 'hatchabot-prod');
    renameSync(b.app, checkout);
    writeFileSync(join(checkout, 'package.json'), '{"name":"hatchabot"}');
    const full = join(b.launchers, 'hatchabot'), old = join(b.launchers, 'agentclaw');
    writeFileSync(full, releasedLauncher('migration', checkout), { mode: 0o755 });
    symlinkSync(full, old);
    if (kind === 'relinked') {
      const link = spawnSync('bash', [join(checkout, 'scripts/link-cli.sh'), '--no-doctor'], b.options);
      expect(link.status, link.stdout + link.stderr).toBe(0);
      expect(readFileSync(full, 'utf8')).toContain('written by scripts/link-cli.sh');
    } else {
      rmSync(join(checkout, 'BUNDLE.json'));
      rmSync(join(checkout, '.node'), { recursive: true });
    }
    const r = spawnSync('bash', [join(checkout, 'scripts/uninstall.sh'), '--yes'], b.options);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const path of [full, old]) expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
  });

  it.each([false, true])('checks the recorded checkout alias before unlinking (retargeted %s)', (retarget) => {
    const b = bundle('app');
    const alias = join(b.home, 'current');
    symlinkSync(b.app, alias);
    const link = spawnSync('bash', [join(alias, 'scripts/link-cli.sh'), '--no-doctor'], b.options);
    expect(link.status, link.stdout + link.stderr).toBe(0);
    if (retarget) {
      const other = join(b.home, 'other');
      cpSync(b.app, other, { recursive: true });
      rmSync(alias);
      symlinkSync(other, alias);
    }
    const r = b.run('uninstall.sh', '--yes');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const name of ['hatchabot', 'hbt']) {
      const file = join(b.launchers, name);
      expect(Boolean(lstatSync(file, { throwIfNoEntry: false }))).toBe(retarget);
      if (retarget) expect(r.stdout).toContain('kept ' + file);
    }
  });

  it.each(['link-cli.sh', 'uninstall.sh'])('%s ignores CDPATH for a relative invocation', (script) => {
    const b = bundle();
    const other = join(b.home, 'other');
    cpSync(b.app, other, { recursive: true });
    expect(b.run('link-cli.sh', '--no-doctor').status).toBe(0);
    const r = spawnSync('bash', ['scripts/' + script, script === 'link-cli.sh' ? '--no-doctor' : '--yes'], {
      ...b.options, cwd: b.app, env: { ...b.options.env, CDPATH: other },
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    if (script === 'link-cli.sh') {
      // A process starting in a symlinked cwd can report its physical path.
      const cli = spawnSync(join(b.launchers, 'hatchabot'), [], b.options);
      expect(cli.status, cli.stderr).toBe(0);
      expect(realpathSync(cli.stdout.trimEnd())).toBe(realpathSync(join(b.app, 'bin/hatchabot.mjs')));
    } else expect(lstatSync(join(b.launchers, 'hatchabot'), { throwIfNoEntry: false })).toBeUndefined();
  });

  it('removes the local hbt before its target when HOME is off PATH', () => {
    const b = bundle('app', 'home:cli', false);
    expect(b.run('link-cli.sh', '--no-doctor').status).toBe(0);
    const short = join(b.launchers, 'hbt'), full = join(b.launchers, 'hatchabot');
    rmSync(short);
    symlinkSync(full, short);
    const onPath = join(b.bin, 'hbt');
    symlinkSync(full, onPath);
    const r = b.run('uninstall.sh', '--yes');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const path of [short, full, onPath]) expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
  });

  it.each(['link-cli.sh', 'uninstall.sh'])('%s refuses a newline checkout before touching its sibling', (script) => {
    const b = bundle('app\n');
    const sibling = join(b.app, '..', 'app');
    mkdirSync(join(sibling, 'scripts'), { recursive: true });
    const marker = join(b.home, 'wrong-helper');
    writeFileSync(join(sibling, 'scripts', 'service-env.sh'), `printf ran > ${shellWord(marker)}\n`);
    const before = '#!/bin/sh\n# locally maintained\n';
    if (script === 'link-cli.sh') rmSync(b.launchers, { recursive: true });
    else writeFileSync(join(b.launchers, 'hatchabot'), before);
    const r = b.run(script, script === 'uninstall.sh' ? '--yes' : '--no-doctor');
    expect(r.status).toBe(2);
    expect(r.stdout + r.stderr).toMatch(/newline/i);
    expect(existsSync(marker)).toBe(false);
    if (script === 'link-cli.sh') expect(existsSync(b.launchers)).toBe(false);
    else expect(readFileSync(join(b.launchers, 'hatchabot'), 'utf8')).toBe(before);
    expect(lstatSync(join(b.launchers, 'hbt'), { throwIfNoEntry: false })).toBeUndefined();
  });

  it('refuses a selected newline checkout before --installed can unlink its sibling’s CLI', () => {
    const b = bundle('app', 'home\n', false);
    const sibling = b.home.slice(0, -1);
    mkdirSync(join(sibling, 'bin'), { recursive: true });
    const cli = join(sibling, 'bin', 'hatchabot.mjs');
    writeFileSync(cli, '// sibling CLI\n');
    const short = join(b.launchers, 'hbt');
    symlinkSync(cli, short);
    const units = join(b.home, '.config', 'systemd', 'user');
    mkdirSync(units, { recursive: true });
    const unit = join(units, 'hatchabot.service');
    writeFileSync(unit, 'WorkingDirectory=%h\n');
    const r = b.run('uninstall.sh', '--installed', '--yes');
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout + r.stderr).toMatch(/newline/i);
    expect(readFileSync(unit, 'utf8')).toBe('WorkingDirectory=%h\n');
    expect(lstatSync(short).isSymbolicLink()).toBe(true);
  });

  it('every child searches only fixture directories', () => {
    const b = bundle();
    expect(b.options.env.PATH?.split(':')).toEqual([b.launchers, b.bin, join(b.bin, 'tools')]);
    const r = spawnSync('bash', ['-c', 'command -v hbt'], b.options);
    expect(r.status).toBe(1);
  });
});

describe('scripts/link-cli.sh on a bundle install leaves another program\'s command where it is (HB-1077)', () => {
  // Another program's command, which writes that it ran when it does.
  const other = (b: ReturnType<typeof bundle>, at: string) => {
    const body = `#!/bin/sh\n# made-up-tool: not Hatchabot\necho "other program ran: $*" >> ${shellWord(join(b.root, 'other.log'))}\n`;
    writeFileSync(at, body, { mode: 0o755 });
    return body;
  };
  const otherRan = (b: ReturnType<typeof bundle>) => existsSync(join(b.root, 'other.log'));

  for (const onPath of [true, false]) {
    it(`another program at ~/.local/bin/hbt (${onPath ? 'on the PATH' : 'not on the PATH'}): kept, and hatchabot is linked`, () => {
      const b = bundle('hatchabot', 'home', onPath);
      const at = join(b.launchers, 'hbt'), body = other(b, at);
      const r = b.run('link-cli.sh', '--no-doctor');
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(readFileSync(at, 'utf8')).toBe(body);
      expect(r.stdout).toContain(`another program here is already called hbt (${at}), so use the full name: hatchabot`);
      expect(r.stdout).toContain(`linked: ${join(b.launchers, 'hatchabot')}\n`);
      b.expectLauncher('hatchabot');
    });
  }

  it('a link there that leads to another program is kept too', () => {
    const b = bundle();
    const tool = join(b.root, 'other-tool'); const body = other(b, tool);
    symlinkSync(tool, join(b.launchers, 'hbt'));
    const r = b.run('link-cli.sh', '--no-doctor');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lstatSync(join(b.launchers, 'hbt')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(b.launchers, 'hbt'), 'utf8')).toBe(body);
  });

  it('another program at ~/.local/bin/hatchabot: kept and not run; the run says so and fails, hbt is still linked', () => {
    const b = bundle();
    const at = join(b.launchers, 'hatchabot'), body = other(b, at);
    const r = b.run('link-cli.sh'); // with the doctor at the end, which would run "hatchabot doctor"
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`${at} is another program, not Hatchabot's, so it was left as it is`);
    expect(readFileSync(at, 'utf8')).toBe(body);
    expect(otherRan(b)).toBe(false);
    b.expectLauncher('hbt');
  });

  it('its own launchers, from a run before or another bundle install, are still replaced', () => {
    const b = bundle();
    expect(b.run('link-cli.sh', '--no-doctor').status).toBe(0);
    const previous = bundle('previous "bundle"');
    expect(previous.run('link-cli.sh', '--no-doctor').status).toBe(0);
    for (const name of ['hatchabot', 'hbt']) writeFileSync(join(b.launchers, name), readFileSync(join(previous.launchers, name)));
    const r = b.run('link-cli.sh', '--no-doctor');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const name of ['hatchabot', 'hbt']) b.expectLauncher(name);
  });

  it('the launcher the rename from AgentClaw wrote (scripts/migrate-rename-host.sh) is replaced, and the link to it then runs this install (review of HB-1077)', () => {
    const b = bundle();
    // What that script writes, for the checkout it moved.
    const migrated = migratedLauncher(join(b.home, 'hatchabot-prod'));
    writeFileSync(join(b.launchers, 'hatchabot'), migrated, { mode: 0o755 });
    symlinkSync(join(b.launchers, 'hatchabot'), join(b.launchers, 'agentclaw'));
    expect(readFileSync('scripts/migrate-rename-host.sh', 'utf8')).toContain(`printf '#!/usr/bin/env bash\\ncd "%s" && exec node_modules/.bin/tsx src/cli.ts "$@"\\n'`);
    const r = b.run('link-cli.sh', '--no-doctor');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const name of ['hatchabot', 'agentclaw']) b.expectLauncher(name);
  });

  it('that launcher is replaced too while the checkout it runs is still there, as long as that checkout is Hatchabot\'s', () => {
    const b = bundle();
    const checkout = join(b.root, 'old "checkout"'); mkdirSync(checkout);
    writeFileSync(join(checkout, 'package.json'), '{\n  "name": "hatchabot",\n  "version": "1.0.0"\n}\n');
    writeFileSync(join(b.launchers, 'hatchabot'), migratedLauncher(checkout), { mode: 0o755 });
    const r = b.run('link-cli.sh', '--no-doctor');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    b.expectLauncher('hatchabot');
  });

  // Another TypeScript tool's wrapper can look much like it: "cd to the
  // project, run its CLI with tsx" is a common shape (review of HB-1077).
  const wrappers: Array<[string, (b: ReturnType<typeof bundle>) => string]> = [
    ['a longer wrapper with the same run line', (b) => `#!/usr/bin/env bash\n# made-up-tool: not Hatchabot\nDIR=${shellWord(join(b.root, 'other-tool'))}\ncd "$DIR" && exec node_modules/.bin/tsx src/cli.ts "$@"\n`],
    ['a missing foreign checkout', (b) => migratedLauncher(join(b.root, 'offline-tool'))],
    ['an unterminated fallback after the migration launcher', (b) => migratedLauncher(join(b.home, 'hatchabot-prod')) + 'exit 37'],
    ['a missing final newline', (b) => migratedLauncher(join(b.home, 'hatchabot-prod')).slice(0, -1)],
    ['an extra final newline', (b) => migratedLauncher(join(b.home, 'hatchabot-prod')) + '\n'],
    ['a modified bundle launcher', (b) => {
      expect(b.run('link-cli.sh', '--no-doctor').status).toBe(0);
      return readFileSync(join(b.launchers, 'hbt'), 'utf8') + '# a local customization\n';
    }],
    ['the same two lines, for a checkout of another tool', (b) => {
      const dir = join(b.root, 'other $HOME `q` and \\ slash'); mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), '{"name":"made-up-tool","author":{"name":"hatchabot"}}\n');
      return migratedLauncher(dir);
    }],
  ];
  for (const [what, write] of wrappers) {
    for (const name of ['hatchabot', 'hbt']) {
      it(`another tool's tsx wrapper at ~/.local/bin/${name} (${what}) is kept`, () => {
        const b = bundle();
        const at = join(b.launchers, name), body = write(b);
        writeFileSync(at, body, { mode: 0o755 });
        const r = b.run('link-cli.sh', '--no-doctor');
        expect(readFileSync(at, 'utf8')).toBe(body);
        if (name === 'hbt') {
          expect(r.status, r.stdout + r.stderr).toBe(0);
          expect(r.stdout).toContain(`another program here is already called hbt (${at})`);
        } else {
          expect(r.status, r.stdout + r.stderr).toBe(1);
          expect(r.stdout).toContain(`${at} is another program, not Hatchabot's, so it was left as it is`);
        }
      });
    }
  }

  it('rejects shell expressions before running a substitution or probing its checkout', () => {
    const b = bundle();
    // Both the literal and expanded candidates lead into the fixture.
    const dir = join(b.root, 'probe-candidate');
    const substitution = '$(mark-evaluation)';
    shim(b.bin, 'mark-evaluation', 'printf ran > "$HOME/evaluated"');
    mkdirSync(dir);
    mkdirSync(dir + substitution);
    const body = migratedLauncher(dir).replace('probe-candidate"', () => 'probe-candidate' + substitution + '"');
    const at = join(b.launchers, 'hatchabot');
    writeFileSync(at, body, { mode: 0o755 });
    // Bash xtrace sees the expanded operands of [, test and the [[ keyword.
    const r = spawnSync('bash', ['-x', join(b.app, 'scripts/link-cli.sh'), '--no-doctor'], b.options);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(existsSync(join(b.home, 'evaluated'))).toBe(false);
    const trace = r.stderr;
    expect(trace).toMatch(/^\++ '?\['? -f /m); // tracing reached the linker's checks
    expect(trace).not.toMatch(/^\++ (?:'?\['?|\[\[|test) (?:! )?-[efdL] .*probe-candidate/m);
    expect(readFileSync(at, 'utf8')).toBe(body);
  });

  it.each([true, false])('keeps a different package’s native link (executable exists %s)', (live) => {
    const b = bundle();
    const dir = join(b.root, 'other-package');
    mkdirSync(join(dir, 'bin'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"other","author":{"name":"hatchabot"}}');
    const target = join(dir, 'bin', 'hatchabot.mjs');
    if (live) writeFileSync(target, '// another CLI\n');
    const at = join(b.launchers, 'hbt');
    symlinkSync(target, at);
    const r = b.run('link-cli.sh', '--no-doctor');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lstatSync(at).isSymbolicLink()).toBe(true);
    expect(readlinkSync(at)).toBe(target);
    if (live) expect(readFileSync(at, 'utf8')).toBe('// another CLI\n');
  });

  it('the rename\'s launcher shape at ~/.local/bin/hbt is kept: that script wrote no hbt', () => {
    const b = bundle();
    const at = join(b.launchers, 'hbt'), body = migratedLauncher(join(b.root, 'old "checkout"'));
    writeFileSync(at, body, { mode: 0o755 });
    const r = b.run('link-cli.sh', '--no-doctor');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(at, 'utf8')).toBe(body);
    b.expectLauncher('hatchabot');
  });

  it('a link left by a native install since removed (it leads nowhere now) is replaced', () => {
    const b = bundle();
    symlinkSync(join(b.root, 'removed-native', 'bin', 'hatchabot.mjs'), join(b.launchers, 'hatchabot'));
    symlinkSync(join(b.launchers, 'hatchabot'), join(b.launchers, 'hbt'));
    const r = b.run('link-cli.sh', '--no-doctor');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const name of ['hatchabot', 'hbt']) b.expectLauncher(name);
  });
});

describe('scripts/link-cli.sh writes a PATH line a new shell reads as written (audit, 2026-10-29)', () => {
  it('a $, a backtick or a quote in the home folder\'s name stays in the profile\'s line, and a second run adds no other', () => {
    const b = bundle('hatchabot', 'home$EXPANSION `x` "q"', false);
    writeFileSync(join(b.home, '.bashrc'), '');
    // ~/.local/bin is not on the PATH yet, so the profile gets the line.
    const link = () => b.run('link-cli.sh', '--no-doctor');
    const r = link();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const shell = spawnSync('bash', ['--noprofile', '--norc', '-c', '. "$HOME/.bashrc"; printf %s "$PATH"'], b.options);
    expect(shell.status, shell.stderr).toBe(0);
    expect(shell.stdout.split(':')[0]).toBe(b.launchers);
    expect(link().status).toBe(0);
    expect(readFileSync(join(b.home, '.bashrc'), 'utf8').match(/# hatchabot CLI/g)).toHaveLength(1);
  });

  it.each([
    ['app:node', 'home', false, true],
    ['app', 'home:cli', true, false],
    ['app', 'home', true, true],
  ] as const)('doctor and the profile for checkout %s and HOME %s', (app, home, prependNode, editProfile) => {
    const b = bundle(app, home, false);
    const rc = join(b.home, '.bashrc');
    writeFileSync(rc, '# existing profile\n');
    const r = b.run('link-cli.sh');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const path = b.options.env.PATH;
    expect(readFileSync(join(b.home, 'doctor-path'), 'utf8')).toBe(prependNode ? b.app + '/.node/bin:' + path : path);
    const shell = spawnSync('bash', ['--noprofile', '--norc', '-c', '. "$HOME/.bashrc"; printf %s "$PATH"'], b.options);
    expect(shell.status, shell.stderr).toBe(0);
    expect(shell.stdout).toBe(editProfile ? b.launchers + ':' + path : path);
    const profile = readFileSync(rc, 'utf8').split('\n');
    expect(profile).toEqual(editProfile
      ? ['# existing profile', '', '# hatchabot CLI', expect.stringMatching(/^export PATH=/), '']
      : ['# existing profile', '']);
    if (!editProfile) expect(r.stdout).toContain('run the linked commands by their full paths');
    for (const name of ['hatchabot', 'hbt']) b.expectLauncher(name);
  });
});
