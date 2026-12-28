import { afterEach, describe, expect, it, vi } from 'vitest';
import childProcess, { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fixtureBin, fixtureToolPath, readerHome, scriptEnv, shellWord, systemPathWithout } from './helpers/scriptEnv.js';
import { LIVE_PID, OTHER_LIVE_PID, busyCurl, clockReached, clockedSleep, gonePid, writeMarker, type MarkerChange } from './helpers/busyStart.js';

// scripts/restart.sh's health probe asks the listener as the service is
// configured (#225). Sandboxed: a temp HOME, and shims for systemctl,
// launchctl, uname, curl and sleep, so nothing reaches the real machine.

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/**
 * A listener that takes the connection and never answers: curl waits for ever,
 * unless it was given a deadline (--max-time), which it then reaches (exit 28).
 */
const HANGS = 'case " $* " in *" --max-time "*) exit 28 ;; esac\nexec /bin/sleep 20\n';

/**
 * A systemctl shim that also writes down, at each call, the PATH the script
 * has then (after its own changes to it) and where npm, curl and systemctl
 * are found on it: so a test can see the script was kept to the fixture's
 * commands (HB-1915 review, 1).
 */
function recordingSystemctl(root: string): string {
  return `#!/usr/bin/env bash
printf '%s\\n' "$PATH" >> ${shellWord(join(root, 'paths'))}
for t in npm curl systemctl; do printf '%s=%s\\n' "$t" "$(command -v "$t")"; done >> ${shellWord(join(root, 'resolved'))}
exit 0
`;
}
/** What recordingSystemctl wrote down: each PATH, and each command where it was found. */
function recorded(root: string) {
  const read = (f: string) => existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8').trim().split('\n').filter(Boolean) : [];
  return { paths: read('paths'), resolved: read('resolved') };
}

/** Restart a fake install whose service answers only at `serving`, and FAKE_ALSO_SERVING if given (with the file `page` beside the install, when there is one); returns the URLs curl was asked for. */
function restart(env: string, serving: string, os = 'Linux', hangs = false, extra: Record<string, string> = {}, data = false, depsRc = 0, folder = '', setup?: (repo: string, home: string) => void, node = true) {
  const root = readerHome('hb-restart-'); dirs.push(root);
  const home = join(root, 'home'); mkdirSync(home);
  const repo = join(root, 'install'); mkdirSync(join(repo, 'scripts'), { recursive: true });
  writeFileSync(join(repo, 'scripts', 'restart.sh'), readFileSync('scripts/restart.sh'), { mode: 0o755 });
  writeFileSync(join(repo, 'scripts', 'upgrade-step.sh'), '#!/bin/sh\necho "step $*" >> step.calls\n', { mode: 0o755 });
  writeFileSync(join(repo, 'scripts', 'service-env.sh'), readFileSync('scripts/service-env.sh'), { mode: 0o644 });
  writeFileSync(join(repo, 'scripts', 'ensure-deps.sh'), `#!/usr/bin/env bash\nexit ${depsRc}\n`, { mode: 0o755 });
  writeFileSync(join(repo, '.env'), env);
  if (data) mkdirSync(join(repo, 'data'));
  if (folder) mkdirSync(join(repo, folder));
  setup?.(repo, home);
  const bin = fixtureBin(root, dirs);
  const asked = join(root, 'curl.log');
  for (const tool of ['launchctl', 'sleep', 'journalctl', 'npm']) writeFileSync(join(bin, tool), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'systemctl'), recordingSystemctl(root), { mode: 0o755 });
  if (node) symlinkSync(process.execPath, join(bin, 'node')); // .env read as the service reads it (env_named)
  const path = fixtureToolPath(bin, ['bash', 'cat', 'cksum', 'cut', 'date', 'dirname', 'env', 'git', 'grep', 'mkdir',
    'mv', 'ps', 'python3', 'rm', 'sed', 'tail', 'tr']);
  writeFileSync(join(bin, 'uname'), `#!/usr/bin/env bash\necho ${os}\n`, { mode: 0o755 });
  // The last argument is the URL; only the listener's real address answers.
  writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash
url="\${@: -1}"
echo "$* " >> ${shellWord(asked)}
${hangs ? HANGS : ''}[ "$url" = ${shellWord(serving)} ] || [ "$url" = "\${FAKE_ALSO_SERVING:-}" ] || exit 1
case "$url" in */healthz) exit 0 ;; esac  # restart discards the health body with -o /dev/null
[ ! -f ../page ] || cat ../page
exit "\${FAKE_PAGE_RC:-0}"
`, { mode: 0o755 });
  // Each of its probes' waits (`sleep 1`) moves the script's own clock (SECONDS) on by the whole minute it waits
  // for an answer: one that does not answer is given up on at its second probe, as it would be a minute on, not
  // after sixty probes run back to back, several process starts each: 17 s at load 330 on CI,
  // against the 15 s this run is given (HB-1631).
  const minuteOn = { 'BASH_FUNC_sleep%%': '() { SECONDS=$((SECONDS + 60)); }' };
  const r = spawnSync('bash', [join(repo, 'scripts', 'restart.sh')], { encoding: 'utf8', env: { ...scriptEnv(home, path, { TMPDIR: home }), ...minuteOn, ...extra }, timeout: 15_000 });
  let calls: string[] = [];
  try { calls = readFileSync(asked, 'utf8').trim().split('\n'); } catch { /* never called */ }
  return { status: r.status, out: r.stdout + r.stderr, calls, repo, root, bin, ...recorded(root) };
}

/** The release in the tree is 1.0.0; its listener's page is `page` (none: nothing written). */
const serves = (page: string | null, pkg = true) => (repo: string) => {
  if (pkg) writeFileSync(join(repo, 'package.json'), '{"name":"x","version":"1.0.0"}\n');
  if (page !== null) writeFileSync(join(dirname(repo), 'page'), page);
};
const PAGE = (v: string) => `<!doctype html><meta name="hatchabot-version" content="${v}"><!-- HATCHABOT_VERSION="${v}" -->\n`;

describe('scripts/restart.sh health probe (#225)', () => {
  it('asks a native-TLS listener over https', () => {
    const r = restart('HATCHABOT_SECRET_KEY=x\nPORT=8443\nHATCHABOT_TLS_CERT=/etc/hb/cert.pem\nHATCHABOT_TLS_KEY=/etc/hb/key.pem\n', 'https://localhost:8443/healthz');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('up on https://localhost:8443');
    expect(r.calls).toHaveLength(1);
  });

  it('asks a listener bound to one address at that address', () => {
    expect(restart('PORT="9090"\nHATCHABOT_BIND=192.0.2.10\n', 'http://192.0.2.10:9090/healthz').status).toBe(0);
    expect(restart('HATCHABOT_BIND=fd00::10\n', 'http://[fd00::10]:8080/healthz').status).toBe(0);
  });

  it('a link-local address with its zone is asked at a URL, the zone\'s % written %25 (RFC 6874; HB-1378)', () => {
    const r = restart('HATCHABOT_BIND=fe80::10%eth0\n', 'http://[fe80::10%25eth0]:8080/healthz');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('up on http://[fe80::10%25eth0]:8080');
  });

  it('reads .env as the service does: the names from before the rename, Windows line endings, and a "# note" kept in the value on Linux (HB-1529)', () => {
    // The service takes AGENTCLAW_BIND and AGENTCLAW_TLS_CERT when the new names are not set: read by sed, plain http on localhost was asked.
    const old = restart('PORT=9137\nAGENTCLAW_BIND=192.0.2.10\nAGENTCLAW_TLS_CERT=/made-up/cert.pem\nAGENTCLAW_TLS_KEY=/made-up/key.pem\n', 'https://192.0.2.10:9137/healthz');
    expect(old.status, old.out).toBe(0);
    expect(old.calls).toHaveLength(1);
    expect(restart('PORT=9137\r\nHATCHABOT_BIND=192.0.2.10\r\nHATCHABOT_TLS_CERT=/made-up/cert.pem\r\n', 'https://192.0.2.10:9137/healthz').status).toBe(0);
    // systemd keeps the note: PORT is then no port, and the service listens on 8080, as with none; asked there, never at an address that is no URL.
    const noted = restart('PORT="9090"  # quoted, with a comment\nHATCHABOT_BIND=192.0.2.10\n', 'http://192.0.2.10:8080/healthz');
    expect(noted.status, noted.out).toBe(0);
    expect(noted.calls).toHaveLength(1);
    // A Mac's launchd job sources .env with bash, which takes the note off.
    expect(restart('PORT="9090"  # quoted, with a comment\nAGENTCLAW_BIND=192.0.2.10\n', 'http://192.0.2.10:9090/healthz', 'Darwin').status).toBe(0);
  });

  it('names the address the service gives out, read as the service reads it, and the command\'s own only when it has none (HB-1542)', () => {
    const up = (env: string, cli = '') => restart(`PORT=9137\n${env}`, 'http://localhost:9137/healthz', 'Linux', false, {}, false, 0, '', (_repo, home) => {
      if (cli) { mkdirSync(join(home, '.config', 'hatchabot'), { recursive: true }); writeFileSync(join(home, '.config', 'hatchabot', 'env'), cli); }
    }).out;
    // Its name from before the rename, which the service takes: a sed that knew the new one alone said "up on http://localhost:9137", with a tip to set it.
    const old = up('AGENTCLAW_PUBLIC_URL=https://box.example.com\n');
    expect(old).toContain('Hatchabot is up — https://box.example.com  (listener: http://localhost:9137)');
    expect(old).not.toContain('Tip:');
    // The whole value, a # in it too, and Windows line endings.
    expect(up('HATCHABOT_PUBLIC_URL="https://box.example.com/#home"\r\n')).toContain('up — https://box.example.com/#home  (');
    const cli = "HATCHABOT_PUBLIC_URL='https://cli.example.com' # its own\n";
    expect(up('HATCHABOT_PUBLIC_URL=https://box.example.com\n', cli)).toContain('up — https://box.example.com  (');
    expect(up('', cli)).toContain('up — https://cli.example.com  (');
  });

  it('with no node on its PATH (cron, a bare ssh, an nvm node), the lines bash reads as systemd does are still read (review of HB-1529)', () => {
    const plain = restart('PORT=9137\nHATCHABOT_BIND=192.0.2.10\n', 'http://192.0.2.10:9137/healthz', 'Linux', false, {}, false, 0, '', undefined, false);
    expect(plain.status, plain.out).toBe(0);
    expect(plain.out).not.toContain('Could not read .env');
    expect(plain.calls).toHaveLength(1);
    // Spaces around the =, quoted whole, the old names, the last line of a name.
    const quoted = restart("PORT = '9137'\nAGENTCLAW_BIND=192.0.2.10\nHATCHABOT_TLS_CERT=\"/made-up/cert.pem\"\nPORT=9138\n", 'https://192.0.2.10:9138/healthz', 'Linux', false, {}, false, 0, '', undefined, false);
    expect(quoted.status, quoted.out).toBe(0);
    // A form feed after the port, which systemd keeps and Number takes off: asked where the service listens.
    const fed = restart('PORT=9137\f\nHATCHABOT_BIND=192.0.2.10\n', 'http://192.0.2.10:9137/healthz', 'Linux', false, {}, false, 0, '', undefined, false);
    expect(fed.status, fed.out).toBe(0);
    expect(fed.out).not.toContain('Could not read .env');
    // What bash cannot read as systemd does is not guessed at: unread, said, and the service asked where it listens with none.
    // A quote left open on an earlier line: systemd reads the lines after it into its value (review of HB-1529).
    for (const env of ['PORT=9137\r\nHATCHABOT_BIND=192.0.2.10\r\n', 'PORT="91\\37"\nHATCHABOT_BIND=192.0.2.10\n', 'X=a\\\nPORT=9137\n', 'HATCHABOT_GREETING="hello\nPORT=9137\nHATCHABOT_BIND=192.0.2.10\n']) {
      const r = restart(env, 'http://localhost:8080/healthz', 'Linux', false, {}, false, 0, '', undefined, false);
      expect(r.status, JSON.stringify(env) + r.out).toBe(0);
      expect(r.out, JSON.stringify(env)).toContain('Could not read .env as the service reads it');
    }
  });

  it('a plain listener (TLS in front, or none) is still asked at http://localhost', () => {
    const r = restart('HATCHABOT_BIND=0.0.0.0\n', 'http://localhost:8080/healthz');
    expect(r.status, r.out).toBe(0);
  });

  it('reads a setting written with spaces around the =, as systemd does (audit, 2026-10-29)', () => {
    const r = restart('PORT = 9137\n  HATCHABOT_TLS_CERT =/etc/hb/cert.pem\nHATCHABOT_BIND= 192.0.2.10\n', 'https://192.0.2.10:9137/healthz');
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toHaveLength(1);
  });

  it('on a Mac, .env is read as the launchd job reads it, with bash: PORT = 9137 sets nothing there (audit, 2026-10-29)', () => {
    // launchd-plist.sh sources .env with bash: the service listens on 8080.
    expect(restart('PORT = 9137\n', 'http://localhost:8080/healthz', 'Darwin').status).toBe(0);
    expect(restart('PORT=7000\nPORT= 9137\n', 'http://localhost:7000/healthz', 'Darwin').status).toBe(0);
    expect(restart('  PORT="9137"  # moved\n', 'http://localhost:9137/healthz', 'Darwin').status).toBe(0);
  });

  it('a listener that takes the connection and never answers: each request ends, and so does the wait (HB-0553)', () => {
    const r = restart('PORT=8080\n', 'http://localhost:8080/healthz', 'Linux', true);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("isn't answering at http://localhost:8080");
    expect(r.calls.length).toBeGreaterThan(1);
    for (const c of r.calls) expect(c).toMatch(/--connect-timeout \d+ --max-time \d+ /);
  });

  it('a listener that does not answer still fails, naming where it was asked', () => {
    const r = restart('HATCHABOT_TLS_CERT=/etc/hb/cert.pem\n', 'nowhere');
    expect(r.status).toBe(1);
    expect(r.out).toContain("isn't answering at https://localhost:8080");
  });
});

describe('scripts/restart.sh asked only whether it serves (HATCHABOT_RESTART_PROBE, review of HB-1456)', () => {
  it('restarts nothing, writes nothing in a record, and asks once: 0 serving, 1 not', () => {
    const d = readerHome('hb-record-'); dirs.push(d);
    const rec = join(d, 'upgrade.from'), kept = 'from v1.0.0\nto v1.1.0\nsays-started\nrestarted\nback\ntries 1\n';
    writeFileSync(rec, kept);
    // ensure-deps fails: a restart would stop there, before asking anything.
    const probe = { HATCHABOT_RESTART_PROBE: '1', HATCHABOT_RESTART_RECORD: rec, HATCHABOT_RESTART_BACK: '1' };
    const up = restart('PORT=9090\n', 'http://localhost:9090/', 'Linux', false, probe, false, 1, '', serves(PAGE('1.0.0')));
    expect(up.status, up.out).toBe(0);
    expect(up.calls).toHaveLength(1);
    expect(up.out).toBe('');
    const down = restart('PORT=9090\n', 'nowhere', 'Linux', false, probe, false, 1, '', serves(PAGE('1.0.0')));
    expect(down.status, down.out).toBe(1);
    expect(down.calls).toHaveLength(1);
    for (const result of [up, down]) expect(existsSync(join(result.repo, 'step.calls'))).toBe(false);
    expect(readFileSync(rec, 'utf8')).toBe(kept);
  });

  it('HB-1889 probe-only cannot confirm a matching page without a readable package version', () => {
    const r = restart('PORT=9090\n', 'http://localhost:9090/', 'Linux', false,
      { HATCHABOT_RESTART_PROBE: '1' }, false, 1, '', serves(PAGE('1.0.0')), false);
    expect(r.status, r.out).toBe(1);
  });

  it('serving is serving the release in the tree: another version answering, a listener with no version (a file server holding a healthz), or a package.json it cannot read is not (review of HB-1456)', () => {
    // It answers at /healthz too, as any listener there may.
    const probe = { HATCHABOT_RESTART_PROBE: '1', FAKE_ALSO_SERVING: 'http://localhost:9090/healthz' };
    const ask = (setup: (repo: string) => void) => restart('PORT=9090\n', 'http://localhost:9090/', 'Linux', false, probe, false, 0, '', setup);
    expect(ask(serves(PAGE('1.0.0'))).status).toBe(0);
    for (const [what, setup] of [
      ['the release left, still running', serves(PAGE('1.1.0'))],
      ['a plain file server', serves('ok\n')],
      ['nothing in the page', serves('')],
      ['no package.json', serves(PAGE('1.0.0'), false)],
    ] as const) {
      const r = ask(setup);
      expect(r.status, what).toBe(1);
      expect(r.calls, what).toHaveLength(1);
      expect(r.calls[0], what).toMatch(/ http:\/\/localhost:9090\/$/); // the page, which names the version
    }
  });
});

describe('scripts/restart.sh under an upgrade that rolls back (HB-0840)', () => {
  // The upgrade.sh that runs is the release's being left: one from before
  // v2.191.0 writes no note of the rollback, but the new release's restart.sh is
  // what failed, and it writes one.
  const UNDER_UPGRADE = { HATCHABOT_UPGRADE_COPY: '/nonexistent/upgrade-copy' };
  const markIn = (repo: string) => join(repo, 'data', 'hatchabot.sqlite.rolled-back');
  /** A bundle install of v2.192.0 that an older upgrade.sh is swapping in from v2.191.0: its record says where it is going. */
  const swappingIn = (to = 'v2.192.0') => (repo: string) => {
    writeFileSync(join(repo, 'BUNDLE.json'), '{"tag":"v2.192.0","sha":"made-up"}\n');
    writeFileSync(join(repo, '.swapping'), `from v2.191.0\nto ${to}\nstage /made/up\npins-recorded\n`);
  };

  it('a release that does not answer under an upgrade writes the time beside the database', () => {
    const r = restart('PORT=8080\n', 'nothing answers', 'Linux', false, UNDER_UPGRADE, true, 0, '', swappingIn());
    expect(r.status, r.out).toBe(1);
    expect(readFileSync(markIn(r.repo), 'utf8')).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/);
  });

  it('nothing is written by a restart that answers, nor by one that fails outside an upgrade', () => {
    const up = restart('PORT=8080\n', 'http://localhost:8080/healthz', 'Linux', false, UNDER_UPGRADE, true);
    expect(up.status, up.out).toBe(0);
    expect(existsSync(markIn(up.repo))).toBe(false);
    const alone = restart('PORT=8080\n', 'nothing answers', 'Linux', false, {}, true);
    expect(alone.status, alone.out).toBe(1);
    expect(existsSync(markIn(alone.repo))).toBe(false);
  });

  // An upgrade.sh from v2.192.0 on names its record and writes its own note
  // (review of HB-0840): restart.sh tells the record once the service manager
  // has restarted the service, and writes no note of its own.
  const record = () => { const d = readerHome('hb-record-'); dirs.push(d); const f = join(d, 'upgrade.from'); writeFileSync(f, 'from v1.0.0\nto v1.1.0\nsays-started\nrestarted\n'); return f; };
  const tail = (f: string) => readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(3);

  it.each([false, true])('HB-1889 waits for the serving version on a recorded restart (changes during restart: %s)', (changes) => {
    const url = 'https://localhost:9137/';
    const setup = (repo: string) => {
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ config: { version: '0.9.0' }, version: '1.0.0' }, null, 2));
      writeFileSync(join(dirname(repo), 'page'), PAGE('0.9.0'));
      if (changes) writeFileSync(join(dirname(repo), 'next-page'), PAGE('1.0.0'));
    };
    const r = restart('PORT=9137\nHATCHABOT_TLS_CERT=/made-up/cert.pem\n', url + 'healthz', 'Linux', false,
      { HATCHABOT_RESTART_RECORD: record(), HATCHABOT_RESTART_BACK: changes ? '' : '1', FAKE_ALSO_SERVING: url,
        'BASH_FUNC_sleep%%': '() { waited=$((${waited:-0} + 10)); SECONDS=$((SECONDS + 10)); if [ "$waited" = 50 ] && [ -f ../next-page ]; then mv ../next-page ../page; fi; }' },
      false, 0, '', setup, false);
    expect(r.status, r.out).toBe(changes ? 0 : 1);
    const urls = r.calls.map(call => call.trim().split(' ').at(-1));
    expect(urls.slice(-2)).toEqual([url + 'healthz', url]);
    expect(readFileSync(join(dirname(r.repo), 'page'), 'utf8')).toBe(PAGE(changes ? '1.0.0' : '0.9.0'));
  });

  it('HB-1889 rejects a matching version marker when curl reports a partial page transfer', () => {
    const url = 'http://localhost:8080/';
    const r = restart('', url + 'healthz', 'Linux', false,
      { HATCHABOT_RESTART_RECORD: record(), FAKE_ALSO_SERVING: url, FAKE_PAGE_RC: '18' },
      false, 0, '', serves(PAGE('1.0.0')));
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('did not confirm version 1.0.0');
  });

  it('HB-1889 a recorded restart that cannot read its own version goes by /healthz alone, as before, and says so', () => {
    const url = 'http://localhost:8080/';
    // No package.json to read: neither node nor python3 can name the release, so a healthy listener is not rolled back.
    const r = restart('', url + 'healthz', 'Linux', false,
      { HATCHABOT_RESTART_RECORD: record(), FAKE_ALSO_SERVING: url }, false, 0, '', serves(PAGE('0.9.0'), false));
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('only /healthz is checked');
    expect(r.calls.map(call => call.trim().split(' ').at(-1))).not.toContain(url);
  });

  it('onto the new release: `started` in the record once the service manager restarted it, and no note of its own, answering or not', () => {
    for (const serving of ['http://localhost:8080/healthz', 'nothing answers']) {
      const rec = record();
      const r = restart('PORT=8080\n', serving, 'Linux', false, { ...UNDER_UPGRADE, HATCHABOT_RESTART_RECORD: rec, FAKE_ALSO_SERVING: 'http://localhost:8080/' }, true, 0, '', serves(PAGE('1.0.0')));
      expect(r.status, r.out).toBe(serving === 'nothing answers' ? 1 : 0);
      expect(tail(rec)).toEqual(['restarted', 'started']);
      expect(existsSync(markIn(r.repo))).toBe(false);
    }
  });

  it('the restart back onto the release gone back to: `back` in the record, and never a note, even when it does not answer in time', () => {
    for (const extra of [{ HATCHABOT_RESTART_BACK: '1' }, { HATCHABOT_RESTART_BACK: '1', HATCHABOT_RESTART_RECORD: record() }] as Array<Record<string, string>>) {
      const r = restart('PORT=8080\n', 'nothing answers', 'Linux', false, { ...UNDER_UPGRADE, ...extra }, true);
      expect(r.status, r.out).toBe(1);
      if (extra.HATCHABOT_RESTART_RECORD) expect(tail(extra.HATCHABOT_RESTART_RECORD)).toEqual(['restarted', 'back']);
      expect(existsSync(markIn(r.repo))).toBe(false);
    }
  });

  it('stopped before the service manager restarted anything (ensure-deps failed): neither line, and no note, under any upgrade', () => {
    for (const extra of [{}, { HATCHABOT_RESTART_RECORD: record() }] as Array<Record<string, string>>) {
      const r = restart('PORT=8080\n', 'nothing answers', 'Linux', false, { ...UNDER_UPGRADE, ...extra }, true, 1);
      expect(r.status, r.out).not.toBe(0);
      if (extra.HATCHABOT_RESTART_RECORD) expect(tail(extra.HATCHABOT_RESTART_RECORD)).toEqual(['restarted']);
      expect(existsSync(markIn(r.repo))).toBe(false);
    }
  });

  it('the note goes beside the database .env names, read as the service reads it: systemd\'s rules on Linux, the launchd job\'s bash on a Mac (review of HB-0840)', () => {
    for (const os of ['Linux', 'Darwin']) {
      const r = restart('PORT=8080\nHATCHABOT_DB=My\\ Data/hb.sqlite\n', 'nothing answers', os, false, UNDER_UPGRADE, false, 0, 'My Data', swappingIn());
      expect(r.status, r.out).toBe(1);
      expect(readFileSync(join(r.repo, 'My Data', 'hb.sqlite.rolled-back'), 'utf8'), os).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/);
    }
  });

  it('only on a restart onto the release that upgrade is going to, by its record: never on an older upgrade.sh\'s repair that restarts the release gone back to (review of HB-0840)', () => {
    // A bundle install: the record is .swapping, the tree's release BUNDLE.json's.
    const onto = restart('PORT=8080\n', 'nothing answers', 'Linux', false, UNDER_UPGRADE, true, 0, '', swappingIn('v2.192.0'));
    expect(existsSync(markIn(onto.repo)), onto.out).toBe(true);
    for (const setup of [swappingIn('v2.191.0'), (repo: string) => writeFileSync(join(repo, 'BUNDLE.json'), '{"tag":"v2.192.0"}\n')]) {
      const r = restart('PORT=8080\n', 'nothing answers', 'Linux', false, UNDER_UPGRADE, true, 0, '', setup);
      expect(r.status, r.out).toBe(1);
      expect(existsSync(markIn(r.repo)), r.out).toBe(false);
    }
    // A git install: the record beside the upgrade's lock, against the tags on the commit checked out.
    // From v2.192.0 the owner named v2.191.0, cut off once restarted; v2.191.0's repair checks v2.192.0 out
    // again and restarts it with this restart.sh, which is slow to answer: the release gone back to.
    const git = (to: string) => (repo: string, home: string) => {
      const env = scriptEnv(home, '/usr/bin:/bin');
      for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'v2.192.0'], ['tag', 'v2.192.0']]) {
        const g = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
        expect(g.status, g.stderr).toBe(0);
      }
      const sum = spawnSync('sh', ['-c', 'printf %s "$1" | cksum | cut -d" " -f1', '_', repo], { encoding: 'utf8', env }).stdout.trim();
      const locks = join(home, '.local', 'state', 'hatchabot'); mkdirSync(locks, { recursive: true });
      writeFileSync(join(locks, `upgrade-${sum}.from`), `from ${to === 'v2.191.0' ? 'v2.192.0' : 'v2.191.0'}\nto ${to}\npins-recorded\nrestarted\n`);
    };
    for (const [to, written] of [['v2.191.0', false], ['v2.192.0', true]] as const) {
      const r = restart('PORT=8080\n', 'nothing answers', 'Linux', false, UNDER_UPGRADE, true, 0, '', git(to));
      expect(r.status, r.out).toBe(1);
      expect(existsSync(markIn(r.repo)), `to ${to}: ${r.out}`).toBe(written);
    }
  });

  it('a git record from an upgrade.sh of v2.171.0 and older says only `from`: the restart onto the release it went to writes the note, one on the release it left does not (HB-1455)', () => {
    // Two releases in a git install; that upgrade.sh wrote `from <release>` and `restarted`, and no `to`.
    const git = (from: string, at: string) => (repo: string, home: string) => {
      const env = scriptEnv(home, '/usr/bin:/bin');
      const g = (...args: string[]) => { const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' }); expect(r.status, r.stderr).toBe(0); return r.stdout.trim(); };
      g('init', '-q'); g('add', '-A'); g('commit', '-qm', 'v2.171.0'); g('tag', 'v2.171.0');
      writeFileSync(join(repo, 'VERSION'), 'v2.192.0\n'); g('add', '-A'); g('commit', '-qm', 'v2.192.0'); g('tag', 'v2.192.0');
      g('checkout', '-q', at);
      const sum = spawnSync('sh', ['-c', 'printf %s "$1" | cksum | cut -d" " -f1', '_', repo], { encoding: 'utf8', env }).stdout.trim();
      const locks = join(home, '.local', 'state', 'hatchabot'); mkdirSync(locks, { recursive: true });
      writeFileSync(join(locks, `upgrade-${sum}.from`), `from ${from === 'sha' ? g('rev-parse', '--short', 'v2.171.0') : from}\nrestarted\n`);
    };
    for (const [from, at, written] of [['v2.171.0', 'v2.192.0', true], ['sha', 'v2.192.0', true], ['v2.171.0', 'v2.171.0', false], ['made-up-ref', 'v2.192.0', false]] as const) {
      const r = restart('PORT=8080\n', 'nothing answers', 'Linux', false, UNDER_UPGRADE, true, 0, '', git(from, at));
      expect(r.status, r.out).toBe(1);
      expect(existsSync(markIn(r.repo)), `from ${from}, at ${at}: ${r.out}`).toBe(written);
    }
  });

  it('a .env it cannot read (no node, or one that fails) is said: the note goes beside the default database, and where it may not be (review of HB-0840)', () => {
    // mark_rolled_back as restart.sh reads it: scripts/service-env.sh's, the one copy (HB-1634).
    const fns = `. ${shellWord(join(process.cwd(), 'scripts', 'service-env.sh'))}`;
    const mark = (node: 'none' | 'fails' | 'works', env: string | undefined) => {
      const root = readerHome('hb-unread-'); dirs.push(root);
      const dir = join(root, 'install'); mkdirSync(join(dir, 'data'), { recursive: true }); mkdirSync(join(dir, 'elsewhere'));
      if (env !== undefined) writeFileSync(join(dir, '.env'), env);
      const bin = fixtureBin(root, dirs);
      writeFileSync(join(bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
      if (node === 'fails') writeFileSync(join(bin, 'node'), '#!/bin/sh\necho "made-up crash" >&2\nexit 1\n', { mode: 0o755 });
      if (node === 'works') symlinkSync(process.execPath, join(bin, 'node'));
      const sys = systemPathWithout(join(root, 'sysbin'), ['node', 'nodejs', 'uname']);
      const r = spawnSync('bash', ['-c', `set -euo pipefail\n${fns}\nmark_rolled_back "$1"`, '_', dir], { encoding: 'utf8', env: scriptEnv(join(root, 'home'), `${bin}:${sys}`) });
      return { r, dir, out: r.stdout + r.stderr };
    };
    // With no node, a line bash cannot read as systemd does (a carriage return); with one that fails, any.
    for (const [node, env] of [['none', 'HATCHABOT_DB=elsewhere/hb.sqlite\r\n'], ['fails', 'HATCHABOT_DB=elsewhere/hb.sqlite\n']] as const) {
      const { r, dir, out } = mark(node, env);
      expect(r.status, out).toBe(0);
      expect(out, node).toContain(`Could not read ${dir}/.env to find the database (node failed, or with none to read it with, it has a line bash cannot read as systemd does), so this rollback is written down beside the one the service opens when .env names none, ${dir}/data/hatchabot.sqlite. If .env names another (HATCHABOT_DB), the next start may take up what the release left had still to do for its agents.`);
      expect(existsSync(join(dir, 'data', 'hatchabot.sqlite.rolled-back')), node).toBe(true);
    }
    // No .env: the service opens the default, and nothing is said.
    const bare = mark('none', undefined);
    expect(bare.out).toBe('');
    expect(existsSync(join(bare.dir, 'data', 'hatchabot.sqlite.rolled-back'))).toBe(true);
    // Read: beside the database it names, and nothing said.
    const read = mark('works', 'HATCHABOT_DB=elsewhere/hb.sqlite\n');
    expect(read.out).toBe('');
    expect(existsSync(join(read.dir, 'elsewhere', 'hb.sqlite.rolled-back'))).toBe(true);
    // With no node, a plain line is read all the same (review of HB-1529).
    const plain = mark('none', 'HATCHABOT_DB=elsewhere/hb.sqlite\n');
    expect(plain.out).toBe('');
    expect(existsSync(join(plain.dir, 'elsewhere', 'hb.sqlite.rolled-back'))).toBe(true);
  });

  it('never makes a record that is not there', () => {
    const gone = join(readerHome('hb-record-'), 'upgrade.from');
    dirs.push(dirname(gone));
    const r = restart('PORT=8080\n', 'http://localhost:8080/healthz', 'Linux', false, { ...UNDER_UPGRADE, HATCHABOT_RESTART_RECORD: gone, FAKE_ALSO_SERVING: 'http://localhost:8080/' }, true, 0, '', serves(PAGE('1.0.0')));
    expect(r.status, r.out).toBe(0);
    expect(existsSync(gone)).toBe(false);
  });
});

describe('scripts/restart.sh while the start is busy with its database (<database>.schema-work.<pid>, HB-1634)', () => {
  const NEVER = 1_000_000_000;
  /**
   * A fake install whose start is busy with its database: markers beside it
   * (`db`, as .env names it or the default) for `pids` from before the
   * restart (`beforeBoot`: written before the machine started); the curl
   * shim (busyCurl) makes the `changes` to them at their probes, and answers
   * from `up` on. Sandboxed as above (shims for systemctl, launchctl,
   * journalctl, uname and curl), with a `sleep` that moves the script's own
   * clock instead of waiting (clockedSleep).
   */
  function busy(o: { pids: number[]; beforeBoot?: boolean; changes?: MarkerChange[]; up?: number; env?: string; db?: string; files?: string[]; extra?: Record<string, string> }) {
    const root = readerHome('hb-restart-busy-'); dirs.push(root);
    const home = join(root, 'home'); mkdirSync(home);
    const repo = join(root, 'install'); mkdirSync(join(repo, 'scripts'), { recursive: true }); mkdirSync(join(repo, 'data'));
    writeFileSync(join(repo, 'scripts', 'restart.sh'), readFileSync('scripts/restart.sh'), { mode: 0o755 });
    writeFileSync(join(repo, 'scripts', 'upgrade-step.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(repo, 'scripts', 'service-env.sh'), readFileSync('scripts/service-env.sh'), { mode: 0o644 });
    writeFileSync(join(repo, 'scripts', 'ensure-deps.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(repo, '.env'), (o.env ?? '').replaceAll('<root>', () => root) + 'PORT=9137\n');
    for (const f of o.files ?? []) writeFileSync(join(repo, f), 'made-up');
    const named = (o.db ?? 'data/hatchabot.sqlite').replaceAll('<root>', () => root);
    const db = named.startsWith('/') ? named : join(repo, named);
    mkdirSync(dirname(db), { recursive: true });
    for (const pid of o.pids) writeMarker(db, pid, o.beforeBoot);
    const bin = fixtureBin(root, dirs);
    // npm a shim too: with none on its PATH, restart.sh puts /opt/homebrew/bin and /usr/local/bin before the shims (HB-1915 review, 1).
    for (const tool of ['launchctl', 'journalctl', 'npm']) writeFileSync(join(bin, tool), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(bin, 'systemctl'), recordingSystemctl(root), { mode: 0o755 });
    symlinkSync(process.execPath, join(bin, 'node'));
    writeFileSync(join(bin, 'uname'), '#!/usr/bin/env bash\necho Linux\n', { mode: 0o755 });
    const count = join(root, 'curl.count'), clock = join(root, 'clock.log');
    writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash\n${busyCurl({ count, db, changes: o.changes ?? [], up: o.up ?? NEVER, answer: ':' })}`, { mode: 0o755 });
    // The system's commands restart.sh uses, and no other (restart's, and stat for a marker's age).
    const path = fixtureToolPath(bin, ['bash', 'cat', 'cksum', 'cp', 'cut', 'date', 'dirname', 'env', 'git', 'grep', 'mkdir',
      'mv', 'ps', 'python3', 'rm', 'sed', 'stat', 'tail', 'tr', 'wc']);
    const r = spawnSync('bash', [join(repo, 'scripts', 'restart.sh')], { encoding: 'utf8', env: { ...scriptEnv(home, path), ...clockedSleep(clock), ...(o.extra ?? {}) }, timeout: 60_000 });
    return { status: r.status, out: r.stdout + r.stderr, probes: Number(readFileSync(count, 'utf8')), clock: clockReached(clock), root, bin, ...recorded(root) };
  }
  const WAITS = /Hatchabot's start is copying its database before a change to its form, or making that change \(.*\/data\/hatchabot\.sqlite\.schema-work\.\d+\): waiting for it, up to 30 minutes, then for the rest of the start\./;
  const DONE = "Hatchabot's start is no longer busy with its database: waiting for the rest of the start.";
  // Each runs a script that probes hundreds of times: slow on a busy machine.
  const SLOW = 120_000;
  const RESTARTED = /Hatchabot's start restarted while changing its database \(a new start is at it: .*\.schema-work\.\d+\): not waiting longer for it\./g;
  const gone = (at: number, pid = LIVE_PID): MarkerChange => ({ at, pid, gone: true });

  it('this fixture and restart\'s keep the script to their own commands: each PATH it has is in the fixture, and npm, curl and systemctl are its shims (HB-1915 review, 1)', () => {
    const runs = [busy({ pids: [], up: 1 }), restart('PORT=9137\n', 'http://localhost:9137/healthz')];
    for (const r of runs) {
      expect(r.status, r.out).toBe(0);
      expect(r.paths.length, r.out).toBeGreaterThan(0);
      const root = realpathSync(r.root);
      for (const path of r.paths) {
        for (const entry of path.split(':')) expect(realpathSync(entry).startsWith(root + sep), `${entry} in ${path}`).toBe(true);
      }
      expect(new Set(r.resolved)).toEqual(new Set(['npm', 'curl', 'systemctl'].map((t) => `${t}=${join(r.bin, t)}`)));
    }
  });

  it('a copy done before the usual 60 s: the rest of the start still has its 60 s from then (S1)', () => {
    const r = busy({ pids: [LIVE_PID], changes: [gone(40)], up: 70 });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(WAITS);
    expect(r.out).toContain(DONE);
    expect(r.out).toContain('Hatchabot is up on http://localhost:9137');
    expect(r.probes).toBe(70);
    // The same start with no marker: the usual 60 (by the script's clock, which real time moves too), and it fails.
    const none = busy({ pids: [], up: 70 });
    expect(none.status).toBe(1);
    expect(none.probes).toBeLessThanOrEqual(60);
    expect(none.clock).toBeLessThanOrEqual(60);
  }, SLOW);

  it('a marker that does not change for minutes (the copy flushed to disk, a slow step) keeps the wait while its process lives (S2)', () => {
    const r = busy({ pids: [LIVE_PID], changes: [gone(150)], up: 180 });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(WAITS);
    expect(r.probes).toBe(180);
    expect(r.clock).toBeGreaterThanOrEqual(175);
  }, SLOW);

  it('a slow step after the copy is waited for as the copy is (S3)', () => {
    const r = busy({ pids: [LIVE_PID], changes: [{ at: 40, pid: LIVE_PID, doing: 'running the schema steps' }, gone(120)], up: 150 });
    expect(r.status, r.out).toBe(0);
    expect(r.out.match(/waiting for it, up to 30 minutes/g)).toHaveLength(1);   // said once
    expect(r.out).toContain(DONE);
    expect(r.probes).toBe(150);
  }, SLOW);

  it('launches the PID probe in its private home with only the fixture environment', () => {
    const parent = readerHome('hb-pid-fixture-'); dirs.push(parent);
    vi.stubEnv('TMPDIR', parent);
    const start = vi.spyOn(childProcess, 'spawnSync').mockReturnValueOnce({
      pid: 42, status: 0, signal: null, output: [], stdout: '', stderr: '',
    });
    try {
      expect(gonePid()).toBe(42);
      const options = start.mock.calls[0]?.[2];
      const home = String(options?.cwd);
      expect(dirname(home)).toBe(parent);
      expect(options?.env).toStrictEqual(scriptEnv(home, '', { TMPDIR: home, NODE_V8_COVERAGE: '' }));
    } finally { start.mockRestore(); vi.unstubAllEnvs(); }
  });

  it('the ended PID probe keeps the runner’s coverage directory untouched', () => {
    const coverage = readerHome('hb-parent-coverage-'); dirs.push(coverage);
    vi.stubEnv('NODE_V8_COVERAGE', coverage);
    try {
      expect(gonePid()).toBeGreaterThan(0);
      expect(readdirSync(coverage)).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('a marker whose process is gone, or one written before the machine started (its pid another process\'s since), is passed over: the usual 60', () => {
    for (const w of [{ pids: [gonePid()] }, { pids: [LIVE_PID], beforeBoot: true }]) {
      const r = busy(w);
      expect(r.status).toBe(1);
      expect(r.out).not.toContain('schema-work');
      expect(r.out).toContain("Service was restarted but isn't answering");
      expect(r.probes).toBeLessThanOrEqual(60);
      expect(r.clock).toBeLessThanOrEqual(60);
    }
  }, SLOW);

  it('a start that fails as it changes the database and is restarted (a crash loop under Restart=) is not waited for: the usual time from the last it was busy, said once', () => {
    const r = busy({ pids: [LIVE_PID], changes: [gone(5), { at: 6, pid: OTHER_LIVE_PID }, gone(12, OTHER_LIVE_PID), { at: 13, pid: 1 }] });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(WAITS);
    expect(r.out.match(RESTARTED)).toHaveLength(1);
    expect(r.clock).toBeLessThanOrEqual(66);   // its last busy probe (about 4 s in), and the 60 s from then
    expect(r.probes).toBeLessThanOrEqual(66);
  }, SLOW);

  it('a CLI command busy beside the service, ending first or starting first, is no restart: the wait follows the service to its end', () => {
    // The CLI's marker (OTHER_LIVE_PID) beside the service's from the start; the CLI ends first.
    const cliEnds = busy({ pids: [LIVE_PID, OTHER_LIVE_PID], changes: [gone(10, OTHER_LIVE_PID), gone(70)], up: 100 });
    expect(cliEnds.status, cliEnds.out).toBe(0);
    expect(cliEnds.out).not.toMatch(RESTARTED);
    expect(cliEnds.probes).toBe(100);
    // The CLI's alone first, the service's from probe 5, the CLI done at 10.
    const cliFirst = busy({ pids: [OTHER_LIVE_PID], changes: [{ at: 5, pid: LIVE_PID }, gone(10, OTHER_LIVE_PID), gone(70)], up: 100 });
    expect(cliFirst.status, cliFirst.out).toBe(0);
    expect(cliFirst.out).not.toMatch(RESTARTED);
    expect(cliFirst.probes).toBe(100);
  }, SLOW);

  it('bounded by HATCHABOT_RESTART_COPY_WAIT_SECS from the start of the wait, never past it, and never less than the usual 60', () => {
    const at = (secs: string) => busy({ pids: [LIVE_PID], extra: { HATCHABOT_RESTART_COPY_WAIT_SECS: secs } });
    const two = at('120');
    expect(two.status).toBe(1);
    expect(two.out).toMatch(/Hatchabot's start is still busy with its database after 2 minutes \(.*\.schema-work\.\d+\): not waiting longer for it\./);
    // The last wait on was chosen before the bound (a real second may tick
    // between that and the sleep); none after it.
    expect(two.clock).toBeLessThanOrEqual(120);
    expect(two.clock).toBeGreaterThanOrEqual(115);
    // Read as a number in base 10: 090 is 90 seconds, not a bash octal error.
    const ninety = at('090');
    expect(ninety.status).toBe(1);
    expect(ninety.out).toContain('up to 90 seconds, then for the rest of the start.');
    expect(ninety.out).toMatch(/still busy with its database after 90 seconds/);
    expect(ninety.clock).toBeLessThanOrEqual(90);
    expect(ninety.clock).toBeGreaterThanOrEqual(85);
    // Under the usual 60: the usual 60.
    const half = at('30');
    expect(half.status).toBe(1);
    expect(half.clock).toBeLessThanOrEqual(60);
    expect(half.clock).toBeGreaterThanOrEqual(55);
    const zero = at('0');
    expect(zero.out).toMatch(/still busy with its database after 0 minutes/);
    expect(zero.out).not.toContain('waiting for it, up to');
    expect(zero.clock).toBeLessThanOrEqual(60);
    // Not a number: the 30 minutes.
    const soon = busy({ pids: [LIVE_PID], changes: [gone(70)], up: 100, extra: { HATCHABOT_RESTART_COPY_WAIT_SECS: 'soon' } });
    expect(soon.status, soon.out).toBe(0);
    expect(soon.out).toMatch(WAITS);
  }, SLOW);

  it('the marker is beside the database the service opens: HATCHABOT_DB, AGENTCLAW_DB, or the database from before the rename (R6)', () => {
    const worlds = [
      { env: 'HATCHABOT_DB=<root>/elsewhere/house.sqlite\n', db: '<root>/elsewhere/house.sqlite' },
      { env: 'AGENTCLAW_DB=data/older.sqlite\n', db: 'data/older.sqlite' },
      { db: 'data/agentclaw.sqlite', files: ['data/agentclaw.sqlite'] },
    ];
    for (const w of worlds) {
      const r = busy({ pids: [LIVE_PID], changes: [gone(70)], up: 100, ...w });
      expect(r.status, `${JSON.stringify(w)}\n${r.out}`).toBe(0);
      expect(r.out).toContain(`${w.db.replace('<root>/', '')}.schema-work.${LIVE_PID}`);
      expect(r.probes).toBe(100);
    }
    // One beside a database the service does not open is not its start's.
    const other = busy({ pids: [LIVE_PID], env: 'HATCHABOT_DB=data/house.sqlite\n', db: 'data/hatchabot.sqlite', up: 100 });
    expect(other.status).toBe(1);
    expect(other.out).not.toContain('schema-work');
    expect(other.probes).toBeLessThanOrEqual(60);
  }, SLOW);
});
