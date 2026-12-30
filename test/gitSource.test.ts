import { describe, expect, it, vi, afterEach } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstThen, heldPort, onFreePort, TAKEN } from './helpers/ports.js';
import { buildGitRemovalScript, buildGitSyncScript, normalizeGitUrl, gitSyncReason, buildPublicGitSyncScript, isPublicGitUrl } from '../src/orchestrator/apps/gitSource.js';
import { makeWorld, seedRunningAgent, as } from './support/world.js';
import { MAX_DATA_SOURCES } from '../src/orchestrator/apps/dataSourceLimits.js';
import * as gitSource from '../src/orchestrator/apps/gitSource.js';
import { exportTemplate, parseTemplate } from '../src/orchestrator/transfer/template.js';
import { fixtureBin, pathEntry } from './helpers/scriptEnv.js';

describe('runtime directories cannot become repo clones or removals (HB-0707)', () => {
  it('refuses reserved names at both clone script builders', () => {
    const repoUrl = 'https://git.example.org/example-owner/notes.git';
    const commit = { name: 'Demo', email: 'demo@example.org' };
    for (const mountName of ['agents', 'cron', 'credentials']) {
      expect(() => buildPublicGitSyncScript({ mountName, httpsUrl: repoUrl }, commit)).toThrow(/folder name.*not allowed/);
      expect(() => buildGitSyncScript({ mountName, sshUrl: 'git@git.example.org:example-owner/notes.git', host: 'git.example.org' }, 'Zml4dHVyZQ==', commit)).toThrow(/folder name.*not allowed/);
    }
  });

  it('removing an old reserved-name source revokes its key without deleting runtime files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-git-reserved-'));
    try {
      mkdirSync(join(dir, '.ssh'));
      mkdirSync(join(dir, 'agents', '.git'), { recursive: true });
      writeFileSync(join(dir, 'agents', 'MEMORY.md'), '# keep runtime memory');
      for (const suffix of ['', '.pub', '-cert.pub']) writeFileSync(join(dir, '.ssh', `agents_deploy${suffix}`), 'made-up-key');
      const bin = join(dir, 'bin'); mkdirSync(bin);
      writeFileSync(join(bin, 'rm'), '#!/bin/sh\nfor p in "$@"; do case "$p" in -f|"$FIXTURE_BASE"/.ssh/agents_deploy*) ;; *) exit 88;; esac; done\nexec /bin/rm "$@"\n', { mode: 0o755 });
      const script = buildGitRemovalScript('agents', 'git@git.example.org:example-owner/agents.git').split('/home/node/.openclaw').join(dir);
      const r = spawnSync('/bin/sh', ['-c', script], { env: { PATH: pathEntry(bin), HOME: dir, FIXTURE_BASE: dir }, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      expect(readFileSync(join(dir, 'agents', 'MEMORY.md'), 'utf8')).toBe('# keep runtime memory');
      expect(readdirSync(join(dir, '.ssh'))).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('normalizeGitUrl', () => {
  it('normalizes ssh, ssh://, and https forms to the ssh clone URL', () => {
    for (const input of [
      'git@github.com:example-owner/household-ai-defs.git',
      'git@github.com:example-owner/household-ai-defs',
      'https://github.com/example-owner/household-ai-defs',
      'https://github.com/example-owner/household-ai-defs.git',
      'ssh://git@github.com/example-owner/household-ai-defs.git',
    ]) {
      expect(normalizeGitUrl(input)).toEqual({
        sshUrl: 'git@github.com:example-owner/household-ai-defs.git',
        httpsUrl: 'https://github.com/example-owner/household-ai-defs.git',
        host: 'github.com',
        repoName: 'household-ai-defs',
      });
    }
  });

  it('supports non-github hosts', () => {
    expect(normalizeGitUrl('git@gitlab.com:team/thing.git')).toMatchObject({
      host: 'gitlab.com',
      repoName: 'thing',
    });
  });

  it('rejects junk, traversal, and shell metacharacters', () => {
    for (const bad of [
      'not a url',
      'github.com/example-owner/repo', // no scheme/user
      'git@github.com:example-owner/../secret.git',
      'git@github.com:example-owner/re;po.git',
      'https://github.com/onlyowner',
      '',
    ]) {
      expect(normalizeGitUrl(bad), bad).toBeNull();
    }
  });
});

describe('buildGitSyncScript', () => {
  const script = buildGitSyncScript(
    { mountName: 'defs', sshUrl: 'git@github.com:example-owner/defs.git', host: 'github.com' },
    'QkFTRTY0',
    { name: 'Stock Watcher', email: 'stock-watcher@example.org' },
  );

  it('writes the key, pins the host, and clones with it', () => {
    expect(script).toContain('/home/node/.openclaw/.ssh/defs_deploy');
    expect(script).toContain('base64 -d'); // key written from base64
    expect(script).toContain('ssh-keyscan');
    expect(script).toContain("clone --quiet 'git@github.com:example-owner/defs.git'"); // when, and to where: test/repoDownload.test.ts
    expect(script).toContain('core.sshCommand');
    expect(script).toContain("user.email 'stock-watcher@example.org'");
  });

  it('shell-quotes the commit name so spaces are safe', () => {
    expect(script).toContain("user.name 'Stock Watcher'");
  });

  it('takes away a .pub or -cert.pub beside the key, which ssh would offer instead of it (HB-0001)', () => {
    const lines = script.split('\n');
    const write = lines.findIndex((l) => l.includes('base64 -d > /home/node/.openclaw/.ssh/defs_deploy'));
    const clean = lines.indexOf('rm -f /home/node/.openclaw/.ssh/defs_deploy.pub /home/node/.openclaw/.ssh/defs_deploy-cert.pub');
    expect(write).toBeGreaterThan(-1);
    expect(clean).toBeGreaterThan(write);
    expect(clean).toBeLessThan(lines.findIndex((l) => l.includes(' clone --quiet ')));
  });
});

describe('a stale <key>.pub on the volume no longer makes the host refuse the key (HB-0001)', () => {
  // The script's key lines in a sandbox (a temp folder for the container's),
  // then ssh -i that key against a throwaway sshd run as this user on a free
  // loopback port, which accepts only the stored key. Skipped where there is
  // no sshd. The failure it guards: ssh offered the .pub's key, never the -i one.
  // It judges the authentication (ssh's own "Authenticated to" line), not the
  // remote command: a CI runner's account let the key in, then exited 1.
  const sshd = '/usr/sbin/sshd';
  // (onFreePort: a port outside the kernel's ephemeral range, chosen again if it was taken first; HB-0505.)
  const keygen = (file: string, comment: string) => execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', file]);

  it.skipIf(!existsSync(sshd))('the stored key gets in although an old .pub and -cert.pub were beside it', async () => {
    const base = mkdtempSync(join(tmpdir(), 'hb-stalepub-'));
    try {
      const sshDir = join(base, '.ssh');
      mkdirSync(sshDir);
      keygen(join(base, 'hostkey'), 'host');
      keygen(join(base, 'stored'), 'stored');
      keygen(join(base, 'stale'), 'stale');
      writeFileSync(join(base, 'authorized_keys'), readFileSync(join(base, 'stored.pub')));
      // sshd on a chosen port: it says when it listens, and a port taken first ends it, so another is
      // chosen. The first one it is given is held here, so that is shown every run.
      const held = await heldPort();
      const { port, opened: live } = await onFreePort((p) => {
        writeFileSync(join(base, 'sshd_config'), [
          `Port ${p}`, 'ListenAddress 127.0.0.1', `HostKey ${join(base, 'hostkey')}`,
          `AuthorizedKeysFile ${join(base, 'authorized_keys')}`, `PidFile ${join(base, 'sshd.pid')}`,
          'StrictModes no', 'UsePAM no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'LogLevel INFO', '',
        ].join('\n'));
        const child = spawn(sshd, ['-D', '-e', '-f', join(base, 'sshd_config')], { stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        return new Promise<ChildProcess | typeof TAKEN>((resolve, reject) => {
          const wait = setTimeout(() => resolve(child), 10_000); // never said: the login loop below waits for it
          child.stderr!.on('data', (d) => { err += d; if (/Server listening on/.test(err)) { clearTimeout(wait); resolve(child); } });
          child.once('exit', () => { clearTimeout(wait); if (/Address already in use/i.test(err)) resolve(TAKEN); else reject(new Error(`sshd ended: ${err}`)); });
        });
      }, { choose: firstThen(held.port) }).finally(() => held.release());
      expect(port).not.toBe(held.port);
      try {
        const key = join(sshDir, 'defs_deploy');
        const login = () => spawnSync('ssh', ['-F', '/dev/null', '-i', key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
          '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=VERBOSE', '-p', String(port), '127.0.0.1', 'true'],
          { env: { PATH: process.env.PATH!, HOME: base }, encoding: 'utf8', timeout: 15_000 });
        // The left-over files, then the sync script's own key lines.
        writeFileSync(`${key}.pub`, readFileSync(join(base, 'stale.pub')));
        writeFileSync(`${key}-cert.pub`, 'not a certificate\n');
        const b64 = readFileSync(join(base, 'stored')).toString('base64');
        const lines = buildGitSyncScript({ mountName: 'defs', sshUrl: 'git@git.example.org:example-owner/defs.git', host: 'git.example.org' }, b64, { name: 'Stock Watcher', email: 'stock-watcher@example.org' })
          .split('\n').filter((l) => /base64 -d|^rm -f/.test(l)).map((l) => l.split('/home/node/.openclaw').join(base));
        // sshd takes a moment to listen; the stale .pub is refused once it does.
        let before = login();
        for (let i = 0; i < 50 && /Connection (refused|reset)|kex_exchange_identification/i.test(before.stderr); i++) { await new Promise((r) => setTimeout(r, 100)); before = login(); }
        expect(before.stderr).toMatch(/Permission denied \(publickey/);
        expect(before.stderr).not.toMatch(/Authenticated to/);
        execFileSync('bash', ['-c', ['set -e', ...lines].join('\n')], { env: { PATH: process.env.PATH!, HOME: base } });
        expect(readdirSync(sshDir).sort()).toEqual(['defs_deploy']);
        const after = login();
        expect(after.stderr).toMatch(/Authenticated to 127\.0\.0\.1 .* using "publickey"/);
        expect(after.stderr).not.toMatch(/Permission denied/);
      } finally { live.kill(); }
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});

describe('removing a git source takes it off the volume (HB-0002)', () => {
  // The removal script's own lines in a sandbox: a temp folder for the container's.
  const env = (base: string) => ({ PATH: process.env.PATH!, HOME: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  const volume = (origin?: string) => {
    const base = mkdtempSync(join(tmpdir(), 'hb-gitrm-'));
    mkdirSync(join(base, '.ssh'));
    for (const f of ['defs_deploy', 'defs_deploy.pub', 'defs_deploy-cert.pub', 'other_deploy']) writeFileSync(join(base, '.ssh', f), 'made-up');
    const clone = join(base, 'defs');
    const git = (...a: string[]) => execFileSync('git', ['-C', clone, ...a], { env: env(base), encoding: 'utf8' }).trim();
    if (origin) {
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q', clone], { env: env(base) });
      git('remote', 'add', 'origin', origin);
      git('config', 'core.sshCommand', 'ssh -i /home/node/.openclaw/.ssh/defs_deploy -o IdentitiesOnly=yes'.split('/home/node/.openclaw').join(base));
      writeFileSync(join(clone, 'notes.md'), 'work');
    }
    return { base, clone, git };
  };
  const run = (script: string, base: string) =>
    spawnSync('bash', ['-c', script.split('/home/node/.openclaw').join(base)], { env: env(base), encoding: 'utf8' });

  it('the key, its .pub and -cert.pub, and the clone of that repo all go; nothing else does', () => {
    const v = volume('https://github.com/example-owner/defs'); // cloned public, added back with a key: same repo
    const res = run(buildGitRemovalScript('defs', 'git@github.com:example-owner/defs.git'), v.base);
    expect(res.status).toBe(0);
    expect(existsSync(v.clone)).toBe(false);
    expect(readdirSync(join(v.base, '.ssh'))).toEqual(['other_deploy']);
    rmSync(v.base, { recursive: true, force: true });
  });

  it('a folder holding another repo stays; only an sshCommand naming the key is taken off', () => {
    const v = volume('git@github.com:example-owner/old-notes.git');
    const res = run(buildGitRemovalScript('defs', 'git@github.com:example-owner/defs.git'), v.base);
    expect(res.status).toBe(0);
    expect(readFileSync(join(v.clone, 'notes.md'), 'utf8')).toBe('work');
    expect(() => v.git('config', '--get', 'core.sshCommand')).toThrow();
    rmSync(v.base, { recursive: true, force: true });
  });

  it('keeps the clone when another source has the name now, or the removal predates the address', () => {
    for (const script of [buildGitRemovalScript('defs', 'git@github.com:example-owner/defs.git', { keepClone: true }), buildGitRemovalScript('defs', null)]) {
      const v = volume('git@github.com:example-owner/defs.git');
      expect(run(script, v.base).status).toBe(0);
      expect(readFileSync(join(v.clone, 'notes.md'), 'utf8')).toBe('work');
      expect(existsSync(join(v.base, '.ssh', 'defs_deploy.pub'))).toBe(false);
      expect(() => v.git('config', '--get', 'core.sshCommand')).toThrow();
      rmSync(v.base, { recursive: true, force: true });
    }
  });

  it('added again with a key of its own: the new key is left, the old one goes (HB-0963)', () => {
    const newKey = 'made-up new key\n';
    const sha = createHash('sha256').update(newKey, 'utf8').digest('hex');
    const script = buildGitRemovalScript('defs', 'git@github.com:example-owner/defs.git', { keepClone: true, unlessKeySha256: sha });
    // Its sync put the new key there: left as it is, and done.
    const synced = volume();
    writeFileSync(join(synced.base, '.ssh', 'defs_deploy'), newKey);
    expect(run(script, synced.base).status).toBe(0);
    expect(readFileSync(join(synced.base, '.ssh', 'defs_deploy'), 'utf8')).toBe(newKey);
    rmSync(synced.base, { recursive: true, force: true });
    // Not synced yet: the file there is the old key, and it goes.
    const old = volume('git@github.com:example-owner/defs.git');
    expect(run(script, old.base).status).toBe(0);
    expect(readdirSync(join(old.base, '.ssh'))).toEqual(['other_deploy']);
    expect(readFileSync(join(old.clone, 'notes.md'), 'utf8')).toBe('work');
    rmSync(old.base, { recursive: true, force: true });
    expect(() => buildGitRemovalScript('defs', null, { unlessKeySha256: 'x; rm -rf /' })).toThrow();
  });

  it('a public repo that never cloned: done, with nothing to remove', () => {
    const v = volume();
    expect(run(buildGitRemovalScript('defs', 'https://github.com/example-owner/defs.git'), v.base).status).toBe(0);
    rmSync(v.base, { recursive: true, force: true });
  });
});

describe('gitSyncReason', () => {
  it('turns the common publickey failure into the actual fix', () => {
    // The real stderr Hatchabot saw in the field.
    const out = gitSyncReason(
      "Cloning into '/home/node/.openclaw/hatchabot-ai'...\n" +
      'git@github.com: Permission denied (publickey).\r\n' +
      'fatal: Could not read from remote repository.\n',
    );
    expect(out).toMatch(/deploy key/i);
    expect(out).toMatch(/rebuild/i);
    expect(out).not.toMatch(/publickey/); // git's words replaced by the user's
  });

  it('distinguishes the other failures an owner can act on', () => {
    expect(gitSyncReason('ERROR: Repository not found.')).toMatch(/wasn't found/i);
    expect(gitSyncReason('Host key verification failed.')).toMatch(/SSH key/i);
    // A host gone silent in the middle: ssh asks it (every 30 s), and says this once it has not answered.
    expect(buildGitSyncScript({ mountName: 'defs', sshUrl: 'git@git.example.org:example-owner/defs.git', host: 'git.example.org' }, 'QkFTRTY0', { name: 'Kitchen', email: 'kitchen@example.org' }))
      .toMatch(/^ {2}GIT_SSH_COMMAND='[^']* -o ServerAliveInterval=30 [^']*' timeout [^']* clone /m);
    expect(gitSyncReason('Timeout, server 192.0.2.1 not responding.\r\nfetch-pack: unexpected disconnect while reading sideband packet\nfatal: early EOF')).toMatch(/stopped answering in the middle/);
    expect(gitSyncReason('ssh: Could not resolve hostname github.com')).toMatch(/network or DNS/i);
  });

  it('keeps git\'s own words for anything unrecognised, bounded', () => {
    expect(gitSyncReason('fatal: something odd happened')).toContain('something odd happened');
    expect(gitSyncReason('')).toBe('Clone failed.');
    expect(gitSyncReason('x'.repeat(500)).length).toBeLessThanOrEqual(200);
  });
});

describe('public repos over https (no deploy key)', () => {
  it('normalizeGitUrl also yields the https clone URL for every input shape', () => {
    for (const u of ['git@github.com:hatchabot/hatchabot.git', 'ssh://git@github.com/hatchabot/hatchabot', 'https://github.com/hatchabot/hatchabot', 'http://github.com/hatchabot/hatchabot.git'])
      expect(normalizeGitUrl(u)!.httpsUrl).toBe('https://github.com/hatchabot/hatchabot.git');
    expect(isPublicGitUrl('https://github.com/a/b.git')).toBe(true);
    expect(isPublicGitUrl('git@github.com:a/b.git')).toBe(false);
    expect(isPublicGitUrl(undefined)).toBe(false);
  });
  it('clones over https only, with no key, no ssh setup, no prompts, and push disabled', () => {
    const s = buildPublicGitSyncScript({ mountName: 'hatchabot', httpsUrl: 'https://github.com/hatchabot/hatchabot.git' }, { name: "O'Brien Bot", email: 'helper@example.org' });
    expect(s).toMatch(/git -c credential\.helper= (?:-c http\.\S+ )*clone --quiet 'https:\/\/github\.com\/hatchabot\/hatchabot\.git'/);
    for (const line of s.split('\n').filter((l) => /\b(clone --quiet|ls-remote)\b/.test(l))) expect(line).toContain('GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https');
    expect(s).toContain('remote.origin.pushurl');
    expect(s).toContain("'O'\\''Brien Bot'"); // quoted
    expect(s).not.toMatch(/ssh|base64|_deploy/);
  });
  describe('a clone kept on the volume from an earlier source at the same mount (#88, #89)', () => {
    // Run the script itself on a real clone in a sandbox: the container's
    // folder is a temp one, and what reaches the network is stood in for (a
    // clone is an empty repo with that origin).
    const run = (script: string, base: string) => {
      const made = [mkdtempSync(join(tmpdir(), 'hb-git-bin-'))], bin = fixtureBin(made[0]!, made);
      const real = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      writeFileSync(join(bin, 'git'), `#!/bin/bash\ncase " $* " in *" ls-remote "*) exit 0 ;; *" clone "*) ${real} init -q "\${@: -1}" && ${real} -C "\${@: -1}" remote add origin "\${@: -2:1}"; exit ;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
      writeFileSync(join(bin, 'ssh-keyscan'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const env = { PATH: `${bin}:${process.env.PATH!}`, HOME: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
      try { return execFileSync('bash', ['-c', script.split('/home/node/.openclaw').join(base)], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
      finally { for (const d of made) rmSync(d, { recursive: true, force: true }); }
    };
    const keptClone = (origin: string) => {
      const base = mkdtempSync(join(tmpdir(), 'hb-git-'));
      const clone = join(base, 'defs');
      const env = { PATH: process.env.PATH!, HOME: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q', clone], { env });
      execFileSync('git', ['-C', clone, 'remote', 'add', 'origin', origin], { env });
      return { base, clone, git: (...a: string[]) => execFileSync('git', ['-C', clone, ...a], { env, encoding: 'utf8' }).trim() };
    };
    const commit = { name: 'Stock Watcher', email: 'stock-watcher@example.org' };

    it('a public clone becomes the writable deploy-key source: ssh origin, push no longer disabled', () => {
      const k = keptClone('https://github.com/example-owner/defs.git');
      k.git('config', 'remote.origin.pushurl', 'PUSH-DISABLED-read-only-public-clone');
      run(buildGitSyncScript({ mountName: 'defs', sshUrl: 'git@github.com:example-owner/defs.git', host: 'github.com' }, 'QkFTRTY0', commit), k.base);
      expect(k.git('config', '--get', 'remote.origin.url')).toBe('git@github.com:example-owner/defs.git');
      expect(() => k.git('config', '--get', 'remote.origin.pushurl')).toThrow();
      expect(readdirSync(k.base).filter((n) => n.startsWith('defs'))).toEqual(['defs']); // same repo: kept in place
      rmSync(k.base, { recursive: true, force: true });
    });

    it('a clone of another repo is moved aside (kept), so the new source clones fresh', () => {
      const k = keptClone('git@github.com:example-owner/old-notes.git');
      writeFileSync(join(k.clone, 'draft.md'), 'unsaved work');
      run(buildPublicGitSyncScript({ mountName: 'defs', httpsUrl: 'https://github.com/example-owner/defs.git' }, commit), k.base);
      const aside = readdirSync(k.base).filter((n) => n.startsWith('defs.replaced-'));
      expect(aside).toHaveLength(1);
      expect(readFileSync(join(k.base, aside[0]!, 'draft.md'), 'utf8')).toBe('unsaved work');
      expect(k.git('config', '--get', 'remote.origin.url')).toBe('https://github.com/example-owner/defs.git');
      rmSync(k.base, { recursive: true, force: true });
    });
  });

  it('explains a private repo reached as public in terms of the fix', () => {
    expect(gitSyncReason("fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'public')).toMatch(/isn't public.*deploy key/);
    expect(gitSyncReason('remote: Repository not found.\nfatal: repository not found', 'public')).toMatch(/wasn't found.*deploy key/);
    // the deploy-key wording is unchanged
    expect(gitSyncReason('git@github.com: Permission denied (publickey).')).toMatch(/deploy key/);
  });
});

describe('the git host key is trusted on first use only (#202)', () => {
  // The script's host-key line, run in a sandbox: a temp folder for the
  // container's, and an ssh-keyscan shim on PATH that answers with whatever
  // key "the network" serves today. ssh-keygen is the real one.
  const newKey = (dir: string, name: string) => {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', join(dir, name)]);
    return readFileSync(join(dir, `${name}.pub`), 'utf8').split(' ').slice(0, 2).join(' ');
  };
  const keyPair = () => {
    const keys = mkdtempSync(join(tmpdir(), 'hb-keys-'));
    try { return [newKey(keys, 'one'), newKey(keys, 'two')] as const; } finally { rmSync(keys, { recursive: true, force: true }); }
  };
  const sync = (served: string, knownHosts?: string) => {
    const base = mkdtempSync(join(tmpdir(), 'hb-hostkey-'));
    try {
      const bin = join(base, 'bin');
      mkdirSync(bin); mkdirSync(join(base, '.ssh'));
      writeFileSync(join(bin, 'ssh-keyscan'), `#!/bin/sh\necho "git.example.org ${served}"\n`, { mode: 0o755 });
      if (knownHosts !== undefined) writeFileSync(join(base, '.ssh', 'known_hosts'), knownHosts);
      const line = buildGitSyncScript({ mountName: 'defs', sshUrl: 'git@git.example.org:example-owner/defs.git', host: 'git.example.org' }, 'QkFTRTY0', { name: 'Stock Watcher', email: 'stock-watcher@example.org' })
        .split('\n').find((l) => l.includes('ssh-keyscan'))!.split('/home/node/.openclaw').join(base);
      execFileSync('bash', ['-c', `set -e\n${line}`], { env: { PATH: `${pathEntry(bin)}:/usr/bin:/bin`, HOME: base }, stdio: ['ignore', 'pipe', 'pipe'] });
      return readFileSync(join(base, '.ssh', 'known_hosts'), 'utf8');
    } finally { rmSync(base, { recursive: true, force: true }); }
  };

  it('a different key served for a host it already trusts is not added; the trusted one stays', () => {
    const [trusted, swapped] = keyPair();
    const before = `git.example.org ${trusted}\n`;
    const after = sync(swapped, before);
    expect(after).toBe(before);
    expect(after).not.toContain(swapped.split(' ')[1]);
  });

  it('a host it has never seen is trusted on first contact', () => {
    const [first] = keyPair();
    expect(sync(first)).toBe(`git.example.org ${first}\n`);
    expect(sync(first, '')).toBe(`git.example.org ${first}\n`);
  });

  it('a refused key says how to proceed', () => {
    expect(gitSyncReason('@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.')).toMatch(/not the key this agent trusted/);
  });
});

describe('HB-0237: the sync scripts refuse a mount name with shell syntax', () => {
  it('throws rather than paste it into a shell line', () => {
    const commit = { name: 'Stock Watcher', email: 'stock-watcher@example.org' };
    expect(() => buildGitSyncScript({ mountName: 'x$(id)', sshUrl: 'git@git.example.org:example-owner/x.git', host: 'git.example.org' }, 'QkFTRTY0', commit)).toThrow(/not allowed/);
    expect(() => buildPublicGitSyncScript({ mountName: '../x', httpsUrl: 'https://git.example.org/example-owner/x.git' }, commit)).toThrow(/not allowed/);
    expect(buildGitSyncScript({ mountName: 'defs.v2', sshUrl: 'git@git.example.org:example-owner/defs.v2.git', host: 'git.example.org' }, 'QkFTRTY0', commit)).toContain('defs.v2');
  });
});

describe('git URLs (night review)', () => {
  it('an ssh:// URL on another port than 22 is not accepted (it used to be cloned from 22)', async () => {
    const { normalizeGitUrl } = await import('../src/orchestrator/apps/gitSource.js');
    expect(normalizeGitUrl('ssh://git@gitea.example.com:2222/me/notes.git')).toBeNull();
    expect(normalizeGitUrl('ssh://git@gitea.example.com:22/me/notes.git')?.sshUrl).toBe('git@gitea.example.com:me/notes.git');
    expect(normalizeGitUrl('ssh://git@gitea.example.com/me/notes.git')?.repoName).toBe('notes');
  });
});

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('data sources: the limit a copy can carry, and one name per agent (audit #070, #073)', () => {
  const repo = (i: number) => ({ id: `ds-${i}`, agentId: 'a1', kind: 'git' as const, access: 'ro' as const, mountName: `notes-${i}`, repoUrl: `https://example.test/household/notes-${i}.git`, createdAt: 'now' });

  it('a 33rd source is refused before anything is written, so the agent still exports and reads back', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    for (let i = 0; i < MAX_DATA_SOURCES; i++) w.store.insertDataSource(repo(i));
    const keys = vi.spyOn(gitSource, 'generateDeployKey');
    const secretsBefore = w.secrets.map.size;
    const added = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/data-sources', headers: as(), payload: { kind: 'git', access: 'ro', repoUrl: 'https://example.test/household/recipes.git' } });
    expect(added.statusCode).toBe(409);
    expect(added.json().error).toMatch(/already has 32 data sources/);
    expect(w.store.listDataSources('a1')).toHaveLength(MAX_DATA_SOURCES);
    expect(keys).not.toHaveBeenCalled();
    expect(w.secrets.map.size).toBe(secretsBefore);
    const pub = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/data-sources', headers: as(), payload: { kind: 'git', access: 'ro', repoUrl: 'https://example.test/household/recipes.git', public: true } });
    expect(pub.statusCode).toBe(409);
    // What it has is still a template that reads back.
    w.provider.execResponses.set('sh', { code: 0, stdout: 'Helps the household cook.', stderr: '' });
    const exported = await exportTemplate({ store: w.store, provider: w.provider }, 'a1');
    expect(parseTemplate(exported.data).dataNeeds).toHaveLength(MAX_DATA_SOURCES);
  });

  it('two adds of repos with one name at once: one is added, the other refused', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    w.store.setAgentState('a1', 'STOPPED');
    vi.spyOn(gitSource, 'generateDeployKey').mockReturnValue({ privateKey: 'made-up private half', publicKey: 'made-up public half' });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let saving = 0;
    const put = w.secrets.put.bind(w.secrets);
    w.secrets.put = async (ref: string, v: string) => { if (ref.startsWith('data-source/')) { saving++; await gate; } return put(ref, v); };
    const add = (owner: string) => w.f.inject({ method: 'POST', url: '/v1/agents/a1/data-sources', headers: as(), payload: { kind: 'git', access: 'rw', repoUrl: `https://example.test/${owner}/shared-notes.git` } });
    try {
      // The first is saving its deploy key when the second arrives.
      const first = add('alder');
      await vi.waitFor(() => expect(saving).toBe(1));
      const second = await Promise.race([add('birch'), new Promise<'still saving'>((r) => setTimeout(() => r('still saving'), 1000))]);
      expect(second === 'still saving' ? second : second.statusCode).toBe(409);
      expect(saving).toBe(1);
      release();
      expect((await first).statusCode).toBe(200);
    } finally { release(); }
    expect(w.store.listDataSources('a1').map((d) => d.mountName)).toEqual(['shared-notes']);
    // Once the first is in, the name stays taken; and a different name is still fine.
    expect((await add('cedar')).statusCode).toBe(409);
    const other = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/data-sources', headers: as(), payload: { kind: 'git', access: 'rw', repoUrl: 'https://example.test/alder/garden-log.git' } });
    expect(other.statusCode).toBe(200);
  });
});
