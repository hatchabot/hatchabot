import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { pathEntry, scriptEnv } from './helpers/scriptEnv.js';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * The VM test beds run on throwaway machines and are not run here; what they
 * write and where is read from the scripts themselves (HB-0042).
 */
describe('the test beds keep the test credential out of /tmp (HB-0042)', () => {
  const clean = readFileSync('scripts/clean-install-test.sh', 'utf8');
  const shared = readFileSync('scripts/shared-host-test.sh', 'utf8');

  it('clean-install-test.sh writes the AI-source body and the session cookie under $HOME, mode 600', () => {
    expect(clean).not.toMatch(/\/tmp\/(body\.json|ck)\b/);
    const aisetup = /cat >"\$OUT\/aisetup\.sh" <<EOF\n([\s\S]*?)\nEOF\n/.exec(clean)?.[1] ?? '';
    const umask = aisetup.indexOf('umask 077');
    expect(umask).toBeGreaterThan(-1);
    expect(aisetup).toContain('BODY="\\$HOME/');
    expect(umask).toBeLessThan(aisetup.indexOf('> "\\$BODY"'));
    expect(aisetup).toMatch(/rm -f "\\\$BODY"/);
  });

  it('shared-host-test.sh gives each tenant its own listener for a proxy, closes it to the others, and probes that (HB-1239)', () => {
    expect(shared).toContain('PROXY[$u]=$((8700 + i))');
    expect(shared).toContain('HATCHABOT_PROXY_PORT=${PROXY[$u]}');
    // In the tenant's own rule, with the app's port: only its user, the router and root reach it.
    expect(shared).toContain('nft add rule inet hb out oif lo tcp dport { ${PORT[$u]}, ${PROXY[$u]}, ${OPS[$u]}, ${EMBED_RULE}${GWBASE[$u]}-$((GWBASE[$u] + 99)) } meta skuid != { ${UIDOF[$u]}, \\$(id -u caddy), 0 } reject with tcp reset');
    for (const probe of ['code $a "http://127.0.0.1:${PROXY[$b]}/v1/config"); [ "$x" = 000 ]', 'probe "${PROXY[$b]}"); [ "$x" = no ]', 'code caddy "http://127.0.0.1:${PROXY[$b]}/v1/config")']) {
      expect(shared).toContain(probe);
    }
  });

  it('tenant bootstrap stops its service, creates the owner, then restarts before using the token', () => {
    const stop = 'systemctl --user stop hatchabot', start = 'systemctl --user start hatchabot';
    expect(shared).toContain('~/shared-host-owner.sh $B');
    expect(readFileSync('docs/shared-host.md', 'utf8')).toMatch(/systemctl --user stop hatchabot[^\n]*\n[^\n]*hbt accounts create owner --host-owner[^\n]*\n[^\n]*systemctl --user start hatchabot/);
    const setup = readFileSync('scripts/setup-host.sh', 'utf8').split('Rootless Docker: enter the first-run setup code').at(-1)!;
    expect(setup.indexOf(stop)).toBeGreaterThan(0);
    expect(setup.indexOf(start)).toBeGreaterThan(setup.lastIndexOf('accounts create USERNAME --host-owner'));
  });

  it.each(['start', 'health'])('a tenant retries owner setup after %s fails using the saved claim and token', failure => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-owner-bed-'));
    const shim = (name: string, body: string) => writeFileSync(join(dir, name), '#!/bin/sh\n' + body, { mode: 0o700 });
    const result = '{"claimUrl":"fixture-claim","cliToken":"fixture-login"}';
    shim('systemctl', 'test "$2" != start || test "$FAIL" != start');
    shim('curl', 'test "$FAIL" != health');
    shim('bash', `test ! -e "$HOME/created" || exit 2\n: > "$HOME/created"\nprintf '%s\\n' '${result}'`);
    shim('cat', 'exec /bin/cat "$@"');
    const run = (fail: string) => spawnSync('/bin/bash', [resolve('scripts/shared-host-owner.sh'), 'http://fixture'], {
      cwd: dir, env: scriptEnv(dir, pathEntry(dir), { FAIL: fail }), encoding: 'utf8',
    });
    try {
      const first = run(failure);
      if (first.error) throw first.error;
      expect(first.status).toBe(1);
      const saved = join(dir, '.hb-owner-setup.json');
      expect(statSync(saved).mode & 0o777).toBe(0o600);
      expect(readFileSync(saved, 'utf8').trim()).toBe(result);
      const second = run('');
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout.trim()).toBe(result);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('shared-host-test.sh sums the memory of every tenant it made, not two named ones', () => {
    expect(shared).not.toMatch(/for u in t1 t2/);
    expect(shared).toContain(`$(seq -f 't%g' 1 "$TENANTS")`);
  });
});

it.each(['clean-install-test.sh', 'shared-host-test.sh', 'make-debian-test-image.sh'])('%s hands lxc its words whole through sg, whose shell is sh (HB-2252)', (name) => {
  const src = readFileSync(`scripts/${name}`, 'utf8');
  const def = src.split('\n').filter((l) => /^L\(\) \{.*\}$/.test(l)).join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'hb-sg-'));
  try {
    const shim = (file: string, body: string) => writeFileSync(join(dir, file), body, { mode: 0o755 });
    shim('id', '#!/bin/sh\necho users\n'); // a shell without the lxd group
    shim('sg', '#!/bin/sh\nexec /bin/sh -c "$3"\n');
    shim('lxc', '#!/bin/sh\nfor a; do printf "%s\\0" "$a"; done\n');
    shim('grep', '#!/bin/sh\nexec /usr/bin/grep "$@"\n');
    const words = ['exec', 'vm', '--', 'su', '-', 'ubuntu', '-c', "set -e\n  test \"$(date)\" && echo 'it''s' \\ $HOME; true\n", '', 'a b'];
    const r = spawnSync('/bin/bash', ['-c', `${def}\nL "$@"`, '_', ...words], { encoding: 'utf8', env: scriptEnv(dir, pathEntry(dir)) });
    expect(r.stderr).toBe('');
    expect(r.stdout.split('\0').slice(0, -1)).toEqual(words);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
