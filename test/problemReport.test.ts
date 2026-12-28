import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { testWorld } from './helpers/testWorld.js';
import { cpuMs } from './helpers/cpuTime.js';
import { until } from './helpers/until.js';
import { boundInput, buildReport, endpointIdentity, issueUrl, knownProblems, lastPass, maskCredentialLayouts, matchKnownProblems, newestLines, newerRelease, readSource, redactForPublic, redactForView, redactReportSecrets, searchSource, searchesRunning, sourcePath, type ReportFacts } from '../src/orchestrator/diagnostics/problemReport.js';
import { playbookText } from '../src/orchestrator/diagnostics/playbook.js';
import { redactSecrets } from '../src/domain/redact.js';
import { entryChunks } from '../src/orchestrator/diagnostics/headings.mjs';

/**
 * "Report a problem" (docs/field-reports.md): a public GitHub issue made from
 * a home machine — what it masks, what it carries, how the link is cut when it
 * is too long, and what of the install the agent may read. Made-up data only.
 */
const ctx = { home: '/home/pat', user: 'pat', host: 'kitchen-box' };

function reportWorld(withGardenSecret = false) {
  return testWorld({
    secrets: {
      put: async () => {},
      get: async (ref: string) => withGardenSecret && ref === 'ref-garden' ? 'seedling-42' : 'x',
      delete: async () => {},
    },
  });
}

describe('redactForPublic', () => {
  it('masks what makes a home machine identifiable, and secrets', () => {
    const out = redactForPublic([
      'open /home/pat/hatchabot/data/x.sqlite failed',
      'ssh://pat@laptop.example.org refused',
      'runner laptop.example-tail.ts.net at 192.168.1.40 and 100.88.1.2, gateway 10.0.0.1',
      'user pat on kitchen-box',
      'mail sam@example.org',
      'key sk-abcdefghijklmnopqrstuvwxyz',
    ].join('\n'), ctx);
    expect(out).not.toMatch(/\/home\/pat|pat@|kitchen-box|192\.168|100\.88|10\.0\.0\.1|sam@example|sk-abc|\.ts\.net/);
    expect(out).toContain('~/hatchabot/data/x.sqlite');
    expect(out).toContain('{private-ip}');
    expect(out).toContain('{user} on {host}');
  });

  it('masks a Telegram bot username, but not Hatchabot; a timestamp is not an address', () => {
    expect(redactForPublic('[telegram] [kitchenhelperbot] starting provider (@KitchenHelperBot) for Hatchabot', ctx)).toBe('[telegram] [{bot}] starting provider ({bot}) for Hatchabot');
    expect(redactForPublic('2026-10-01T00:23:10.123+00:00 ok; peer 10.1.2.3', ctx)).toBe('2026-10-01T00:23:10.123+00:00 ok; peer {private-ip}');
  });

  it('masks private IPv6 addresses as it does private IPv4 ones; times, public addresses and code stay (#211)', () => {
    const out = redactForPublic([
      'runner at fd00:1234::5 and http://[fd7a:115c:a1e0::12]:8091/health',
      'link fe80::1c2b:3dff:fe4e:5f60%eth0, loopback ::1, mapped ::ffff:192.168.1.40',
      'full fd12:3456:789a:0001:0000:0000:0000:0005.',
    ].join('\n'), {});
    expect(out).not.toMatch(/fd00|fd7a|fe80|::1\b|::ffff|192\.168|fd12/);
    expect(out).toBe('runner at {private-ip} and http://[{private-ip}]:8091/health\nlink {private-ip}, loopback {private-ip}, mapped {private-ip}\nfull {private-ip}.');
    const keep = 'at 10:00:00 and 2026-10-01T00:23:10.123+00:00; std::vector, a::b::c, a :: b; listening on 0.0.0.0:80, mask 255.255.255.0';
    expect(redactForPublic(keep, {})).toBe(keep);
  });

  it('masks a mapped private address written in hex as it does the dotted one (audit, 2026-10-22)', () => {
    expect(redactForPublic('peer ::ffff:a00:7 and 0:0:0:0:0:ffff:c0a8:128 up', {})).toBe('peer {private-ip} and {private-ip} up');
    expect(redactForPublic('public ::ffff:8c52:7003', {})).toBe('public {ip}');
  });

  it('masks a private address however its zeros are written (HB-0365)', () => {
    for (const a of ['0:0::ffff:c0a8:0102', '0::FFFF:192.168.1.2', '0000:0:0:0::ffff:a00:7', '0:0:0:0:0:ffff:10.0.0.7', '0:0:0:0:0:0:0:1', '0::1', 'fd7a:0:0::5']) {
      expect(redactForPublic(`peer ${a} up`, {}), a).toBe('peer {private-ip} up');
    }
    for (const a of ['0:0::ffff:8c52:7003', '0::ffff:140.82.112.3', '2001:db8:0::ffff:c0a8:102', '::ffff:0:c0a8:102']) {
      expect(redactForPublic(`peer ${a} up`, {}), a).toBe('peer {ip} up');
    }
  });

  it('masks public addresses too, and leaves an image, a version and ordinary words alone (HB-0405)', () => {
    expect(redactForPublic('pulled ghcr.io/hatchabot/runtime:2026.9.6 from 140.82.112.3; patience', ctx)).toBe('pulled ghcr.io/hatchabot/runtime:2026.9.6 from {ip}; patience');
    expect(redactForPublic('public address 203.0.113.7 and 2001:db8::7, Chromium 119.0.6045.105, OpenClaw 2026.9.6', ctx)).toBe('public address {ip} and {ip}, Chromium 119.0.6045.105, OpenClaw 2026.9.6');
  });

  // Each of these went into a public issue as written, under a panel saying they were masked.
  describe('what the panel promises (HB-0405)', () => {
    const c = { ...ctx, hosts: ['studio-laptop', 'studio-laptop.example.org'], users: ['someone'] };
    it("masks a runner's user and host, in docker's and ssh's own words", () => {
      expect(redactForPublic('docker -H ssh://someone@studio-laptop stop x', c)).toBe('docker -H ssh://{user}@{host} stop x');
      expect(redactForPublic('ssh: connect to host studio-laptop port 22: refused', c)).toBe('ssh: connect to host {host} port 22: refused');
      expect(redactForPublic('tcp://studio-laptop:2376 is down', c)).toBe('tcp://{host}:2376 is down');
      expect(redactForPublic('someone is in the wrong group', c)).toBe('{user} is in the wrong group');
    });
    it('masks a machine this app has no record of, by its shape', () => {
      expect(redactForPublic('docker -H ssh://sam@old-nas stop x', ctx)).toBe('docker -H ssh://{user}@{host} stop x');
      expect(redactForPublic('sam@old-nas: Permission denied', ctx)).toBe('{user}@{host}: Permission denied');
      expect(redactForPublic('ssh: Could not resolve hostname old-nas: nope', ctx)).toBe('ssh: Could not resolve hostname {host}: nope');
      expect(redactForPublic('ssh: connect to host old-nas port 22', ctx)).toBe('ssh: connect to host {host} port 22');
      expect(redactForPublic('ssh://[fd7a:115c::1]:22 and tcp://old-nas:2376', ctx)).toBe('ssh://{host}:22 and tcp://{host}:2376');
      expect(redactForPublic('ping old-nas.local and old-nas.lan', ctx)).toBe('ping {host} and {host}');
    });
    it('a package and its version is not a user at a host', () => {
      expect(redactForPublic('npm i openclaw@latest @types/node', ctx)).toBe('npm i openclaw@latest @types/node');
    });
    it('masks every absolute path outside the system folders', () => {
      expect(redactForPublic('open /srv/family-name/hatchabot/data/hatchabot.sqlite failed', ctx)).toBe('open {path} failed');
      expect(redactForPublic('/home/someone/.ssh/config and /Users/someone/x', ctx)).toBe('{path} and {path}');
      expect(redactForPublic('-v /srv/a/b:/mnt/c/d, HOME=/data/e/f, "/srv/g/h"', ctx)).toBe('-v {path}:{path}, HOME={path}, "{path}"');
      expect(redactForPublic('file:///srv/a/b and unix:///home/pat/.docker/run/docker.sock', ctx)).toBe('file://{path} and unix://{path}');
      expect(redactForPublic('in /srv/Family Name/hatchabot and /srv/Family\\ Name/x, then', ctx)).toBe('in {path} and {path}, then');
      expect(redactForPublic("'/srv/Family Name.txt'", ctx)).toBe("'{path}'");
    });
    it('a longer name beginning with the home folder is not inside it', () => {
      expect(redactForPublic('/home/patricia/x and /mnt/home/pat/x', ctx)).toBe('{path} and {path}');
    });
    it('inside home, only this app and the dot-folders are named', () => {
      expect(redactForPublic('/home/pat/hatchabot-data/x, /home/pat/.ssh/config, /home/pat/Documents/family-name/y, ~/Taxes', ctx))
        .toBe('~/hatchabot-data/x, ~/.ssh/config, ~/{path}, ~/{path}');
    });
    it('keeps what a fix needs and says nothing about the person', () => {
      const keep = [
        'at /usr/lib/node_modules/openclaw/dist/x.js:12:3', '--- /dev/null', 'dial unix /var/run/docker.sock', 'POST /v1/hosts/abc',
        'Please run /login', 'see docs/backups.md, ./scripts/x.sh, ../a/b', '--- a/src/x.ts', 'https://github.com/hatchabot/hatchabot/issues/1',
        'and/or TCP/IP', 'a / b / c', '.replace(/\\/+$/, "")', 'ghcr.io/hatchabot/runtime:2026.9.6',
      ].join('\n');
      expect(redactForPublic(keep, ctx)).toBe(keep);
    });
    it('masks a path whole, in any script and past any punctuation: the rest of it went public', () => {
      for (const p of ['/srv/Иванов/семья/taxes.pdf', '/mnt/nas/写真/家族', '/srv/Müller/Familie/taxes.pdf', '/Users/Pat Smith Jr/Docs/x', "/Volumes/Pat's Passport/Backups/x", "/srv/o'brien/taxes/x", '/srv/smith,jones/x/y', '/srv/smith&jones/x/y', '/Volumes/My Passport Drive/Backups/x', '/srv/St. Mary/x', '/srv/Smith (2025)/x', '/srv/Pat’s Stuff/x', '/srv/Tax - 2025/x', '/srv/Pat & Sam/x', '/srv/😀 Photos/x', '/😀/x', '/srv/a«b»/c', '/srv/a\\b/c', '/srv/Smith Family Trust Tax Records For The Year/2025/x', '/srv/a/b.c’d/e']) {
        expect(redactForPublic(`open ${p}`, ctx), p).toBe('open {path}');
      }
      expect(redactForPublic('file:///srv/My Folder/x', ctx)).toBe('file://{path}');
      expect(redactForPublic('/home/pat/Smith Family/taxes/2025.pdf', ctx)).toBe('~/{path}');
      expect(redactForPublic('/home/pat/Tax Return Smith.pdf', ctx)).toBe('~/{path}');
      expect(redactForPublic('~/Family Photos/x/y and ~/Müller/x', ctx)).toBe('~/{path} and ~/{path}');
    });
    it('masks paths in the other ways they are written', () => {
      for (const p of ['//nas/photos/pat', '\\\\nas\\photos\\pat', 'C:\\Users\\Pat\\Documents\\taxes.pdf', 'C:\\Users\\Pat Smith\\My Documents\\x.pdf', 'D:/Family/x', '~other/Documents/x']) {
        expect(redactForPublic(`see ${p}`, ctx), p).toBe('see {path}');
      }
      expect(redactForPublic('$HOME/Documents/Smith-Taxes/x and ${HOME}/Taxes', ctx)).toBe('$HOME/{path} and ${HOME}/{path}');
      expect(redactForPublic('%USERPROFILE%\\Documents\\x', ctx)).toBe('%USERPROFILE%\\{path}');
      expect(redactForPublic('smb://nas/My Photos/pat x/y', ctx)).toBe('smb://{path}');
      expect(redactForPublic('?path=%2Fsrv%2FSmith%20Family%2Fx&y=1', ctx)).toBe('?path={path}&y=1');
      expect(redactForPublic('"~/Family Photos/a b.pdf" and \'/srv/smith/x y.txt\'', ctx)).toBe('"~/{path}" and \'{path}\'');
    });
    it('what comes after a space in a path: more path is masked, a sentence stays', () => {
      expect(redactForPublic('open /srv/a/b failed to read', ctx)).toBe('open {path} failed to read');
      expect(redactForPublic('/srv/a/b: no such file', ctx)).toBe('{path}: no such file');
      expect(redactForPublic('/srv/a/b, see the log', ctx)).toBe('{path}, see the log');
      expect(redactForPublic('the end of /srv/a/bb. Next sentence', ctx)).toBe('the end of {path}. Next sentence');
      expect(redactForPublic('/srv/Smith Family failed', ctx)).toBe('{path} failed');
      expect(redactForPublic('“/srv/a/b” failed…', ctx)).toBe('“{path}” failed…');
      // More words than that, and a word in lowercase with nothing path-like after it, can't be told from a sentence.
      expect(redactForPublic('/srv/smith family failed', ctx)).toBe('{path} family failed');
    });
    it('a system folder keeps only what names nothing of the person\'s', () => {
      for (const p of ['/etc/letsencrypt/live/smith-family.example.org/fullchain.pem', '/etc/wireguard/pat-phone.conf', '/etc/nginx/sites-enabled/smith.conf', '/dev/disk/by-label/SMITH-BACKUP', '/dev/mapper/smith-root', '/usr/lib/../../srv/Smith/x', '/tmp/../srv/smith/x', '/usr/local/share/smith-family/x', '/var/lib/docker/volumes/smith_data/_data/x', '/Library/Application Support/Smith/x']) {
        expect(redactForPublic(`see ${p}`, ctx), p).toBe('see {path}');
      }
      const keep = ['/etc/hosts', '/etc/ssh/sshd_config', '/etc/docker/daemon.json', '/etc/systemd/system/hatchabot.service', '/dev/sda1', '/dev/shm/x', '/usr/local/bin/node', '/usr/lib/x.js failed in y/z', '/var/lib/docker/overlay2/ab/merged', '/run/user/1000/docker.sock', '/Applications/Docker.app/Contents/x'].join('\n');
      expect(redactForPublic(keep, ctx)).toBe(keep);
    });
    it('inside home, only the real app folders and dot-folders with nothing personal in them are named', () => {
      for (const p of ['~/.local/share/Trash/files/Smith Taxes.pdf', '~/hatchabot-smith-family/x/y', '~/hatchabotsmith/x', '~/.config/Smith/x', '~/.config/smith family/x', '~/.Trash/x', '~/.cache/family-photos/x']) {
        expect(redactForPublic(`see ${p}`, ctx), p).toBe('see ~/{path}');
      }
      expect(redactForPublic('see ~/.ssh/pat-at-work.pem', { home: '/home/x' })).toBe('see ~/{path}');
      const keep = ['~/.ssh/config is missing', '~/.ssh/id_ed25519.pub', '~/.ssh/known_hosts:12', '~/.docker/run/docker.sock', '~/.npm/_logs/2026-x.log', '~/hatchabot/docs/README.md', '~/hatchabot-data/x', '~/hatchabot-prod/x'].join('\n');
      expect(redactForPublic(keep, ctx)).toBe(keep);
    });
    it('container paths a fix needs stay, while nothing in them looks personal (finding 5)', () => {
      const keep = ['/home/node/.openclaw/openclaw.json: invalid', '/app/dist/index.js:12:3', '/app/README.md', '/tmp/a/b', '/tmp/hb-xyz/seed.sh: not found'].join('\n');
      expect(redactForPublic(keep, ctx)).toBe(keep);
      for (const p of ['/tmp/Smith/x', '/tmp/smith-family/x', '/tmp/Иванов/x', '/app/Иванов/x', '/home/node/Smith Taxes/x', '/home/node/.openclaw/workspace/tax-2025/x']) {
        expect(redactForPublic(`see ${p}`, ctx), p).toBe('see {path}');
      }
    });
    it('a route pattern in code is not a file path; a real path in the same quotes is', () => {
      const code = "app.get('/join/:code', h); app.post(\"/a/:id/b\", h); fetch(`/join/${code}`); fetch(`/v1/hosts/${id}`);";
      expect(redactForPublic(code, ctx)).toBe(code);
      expect(redactForPublic("read('/srv/Smith/:x')", ctx)).toBe("read('{path}')");
      expect(redactForPublic("read('/join/abc')", ctx)).toBe("read('{path}')");
      expect(redactForPublic('curl /join/:code', ctx)).toBe('curl {path}');
    });
    it("masks the machine in ssh's own errors, whatever the wording (finding 2)", () => {
      for (const [m, want] of [
        ["Warning: Permanently added 'mybox' (ED25519) to the list of known hosts.", "Warning: Permanently added '{host}' (ED25519) to the list of known hosts."],
        ["Warning: Permanently added '[mybox]:2222,203.0.113.9' (ED25519).", "Warning: Permanently added '{host}' (ED25519)."],
        ['Connection closed by mybox port 22', 'Connection closed by {host} port 22'],
        ['Connection reset by mybox port 22', 'Connection reset by {host} port 22'],
        ['Connection closed by authenticating user sam mybox port 22', 'Connection closed by authenticating user {user} {host} port 22'],
        ['Connection to mybox closed.', 'Connection to {host} closed.'],
        ['Connection to mybox port 22 timed out', 'Connection to {host} port 22 timed out'],
        ['Host key for mybox has changed', 'Host key for {host} has changed'],
        ["The authenticity of host 'mybox (203.0.113.9)' can't be established.", "The authenticity of host '{host}' can't be established."],
        ['Unable to negotiate with mybox port 22: no matching', 'Unable to negotiate with {host} port 22: no matching'],
        ['Received disconnect from mybox port 22:11: bye', 'Received disconnect from {host} port 22:11: bye'],
        ['Timeout, server mybox not responding.', 'Timeout, server {host} not responding.'],
        ['Connection closed by 203.0.113.9 port 22', 'Connection closed by {ip} port 22'],
      ]) expect(redactForPublic(m!, ctx), m).toBe(want);
      for (const m of ['Connection closed by remote host', 'Connection reset by peer', 'Connection refused', 'Host key verification failed.', 'Connection timed out']) {
        expect(redactForPublic(m, ctx), m).toBe(m);
      }
    });
    it('masks a folder on a machine that is masked; a route or a lone name after it stays', () => {
      expect(redactForPublic('http://mybox.local/Family/Taxes/x and http://10.0.0.5/Family/Taxes', ctx)).toBe('http://{host}{path} and http://{private-ip}{path}');
      expect(redactForPublic('https://old-nas.lan/v1/hosts/abc and http://10.0.0.5:8091/health and 10.0.0.5/24', ctx)).toBe('https://{host}/v1/hosts/abc and http://{private-ip}:8091/health and {private-ip}/24');
    });
    it("masks the machine behind a URL's password, and a folder on it", () => {
      expect(redactForPublic('ssh://pat:fakepw@mybox:22/x', {})).toBe('ssh://***:***@{host}:22/x');
      expect(redactForPublic('http://pat:fakepw@mybox:2375/_ping', {})).toBe('http://***:***@{host}:2375/_ping');
      expect(redactForPublic('ssh://mybox/srv/smith/x and tcp://mybox:2376/a/b', {})).toBe('ssh://{host}{path} and tcp://{host}:2376{path}');
      expect(redactForPublic('Cannot connect at ssh://mybox. Is it running?', {})).toBe('Cannot connect at ssh://{host}. Is it running?');
    });
    it('masks an email in any script, and URL-encoded (finding 3)', () => {
      expect(redactForPublic('?login_hint=pat%40example.com&x=1', {})).toBe('?login_hint={email}&x=1');
      for (const a of ['josé@example.com', 'müller@example.com', 'PAT@EXAMPLE.COM', 'sam.doe+x@example.org', 'pat@exämple.de']) {
        expect(redactForPublic(`mail ${a}.`, {}), a).toBe('mail {email}.');
      }
      expect(redactForPublic('Sam <sam@example.org>', {})).toBe('Sam <{email}>');
      expect(redactForPublic('pat@10.0.0.5 and pat@1box', {})).toBe('{email} and {user}@{host}');
    });
    it('an @ before a version or a digest is not an address (finding 5)', () => {
      for (const k of ['npm ERR! openclaw@2026.9.8 postinstall', 'runtime@sha256:abc123', 'npm i openclaw@latest @types/node @scope/pkg@1.2.3', 'node@22', 'x@1.2.3-beta.1', 'x@v2', 'x@next', 'x@^1.2.3', '@ts-ignore']) {
        expect(redactForPublic(k, {}), k).toBe(k);
      }
    });
    it('masks a name carrying a public address, a MAC address and a phone number (finding 3)', () => {
      for (const n of ['c-73-1-2-3.hsd1.ca.example.net', 'ec2-203-0-113-5.compute-1.amazonaws.com', '203-0-113-5.isp.example.net', '203.0.113.5.nip.io', 'ip-172-31-5-7', 'MYBOX.EXAMPLE.TS.NET', 'mybox.LOCAL', 'mybox.home.arpa', 'mybox.internal']) {
        expect(redactForPublic(`from ${n}.`, {}), n).toMatch(/^from \{(host|tailnet-host)\}\.$/);
      }
      for (const k of ['host.docker.internal', 'settings.local.json', '.env.local', 'file-1-2-3-4.js', 'foo-1-2-3-4.tar.gz', 'github.com', 'node-22.1.0.tar.gz']) expect(redactForPublic(k, {}), k).toBe(k);
      expect(redactForPublic('mac aa:bb:cc:dd:ee:ff and AA-BB-CC-DD-EE-FF up', {})).toBe('mac {mac} and {mac} up');
      expect(redactForPublic('call +1 555 867 5309, +15558675309, (555) 867-5309 or 555-867-5309.', {})).toBe('call {phone}, {phone}, {phone} or {phone}.');
      expect(redactForPublic(`telegram user 12345, ${['chat', 'id'].join('_')}=54321, "user_id": 12345`, {})).toBe('telegram user {id}, chat_id={id}, "user_id": {id}');
      const keep = '2026-10-01T00:23:10.123+00:00 at 1.2.3+20261101; took 1234567890 ms; +2026-11-05 added; @@ -1,3 +1,4 @@; port 8080, 10:00:00, sha ab:cd';
      expect(redactForPublic(keep, {})).toBe(keep);
    });
    it('a username is masked in any case, wherever it comes from (finding 3)', () => {
      const u = { ...ctx, user: 'samdoe', home: '/home/samdoe', users: ['robin99'] };
      expect(redactForPublic('Samdoe and SAMDOE and samdoe; Robin99 ran', u)).toBe('{user} and {user} and {user}; {user} ran');
      expect(redactForPublic('PAT ran as pat', ctx)).toBe('{user} ran as {user}');
    });
    it("each part of a person's name is masked, in any case; an everyday word only as written (finding 3)", () => {
      const p = { ...ctx, user: undefined, people: ['Alice Example', 'Bo', 'Li Wei', 'Will Sandoval', 'Sam', 'José García', 'Mary-Jane O\'Brien', 'Rose', '田中太郎', 'Test User', 'The Family'] };
      for (const [a, b] of [
        ['Alice asked it', '{name} asked it'], ['alice asked it', '{name} asked it'], ['ALICE EXAMPLE asked', '{name} asked'], ['Alice Example asked', '{name} asked'], ['alice-example asked', '{name} asked'],
        ['sam and SAM ran', '{name} and {name} ran'], ['Bo said', '{name} said'], ['Wei and Li Wei', '{name} and {name}'], ['Sandoval said', '{name} said'], ['Will Sandoval said', '{name} said'],
        ['Will said it will fail', '{name} said it will fail'], ['Rose saw a rose', '{name} saw a rose'],
        ['Jose and josé and GARCÍA', '{name} and {name} and {name}'], ["Alice's agent, Sam's too", "{name}'s agent, {name}'s too"], ['Jane and Brien', '{name} and {name}'], ['田中太郎さん said', '{name}さん said'],
      ] as const) expect(redactForPublic(a, p), a).toBe(b);
      // What names nobody stays, and so do words that only contain a name.
      const keep = 'bo said to go; the test user in the family; samples and alicetown; an example; dons, do not';
      expect(redactForPublic(keep, p)).toBe(keep);
    });
    it("a chat app's id the app knows is masked exactly, and a number like it stays", () => {
      expect(redactForPublic('from 12345 and 123456', { ...ctx, ids: ['12345', '42'] })).toBe('from {id} and 123456');
    });
    it("this machine's name without its .local (finding 3)", () => {
      const m = { home: '/Users/samdoe', user: 'samdoe', host: 'Sams-Notebook.local' };
      expect(redactForPublic('Sams-Notebook.local up; Sams-Notebook up; sams-notebook up', m)).toBe('{host} up; {host} up; {host} up');
      expect(redactForPublic('This machine (Sams-Notebook.local) up', { ...m, hosts: ['This machine (Sams-Notebook.local)'] })).toBe('This machine ({host}) up');
    });
    it('a name matches however its words are joined, and is not cut by a _', () => {
      const n = { ...ctx, names: ['Family Recipes', 'family-recipes'] };
      for (const a of ['Family Recipes', 'family recipes', 'FAMILY RECIPES', 'Family  Recipes', 'Family%20Recipes', 'family_recipes']) expect(redactForPublic(`see ${a} now`, n), a).toBe('see {name} now');
      expect(redactForPublic('volume hatchabot-family-recipes_data', n)).toBe('volume hatchabot-{name}_data');
    });
    it("generic words in a runner's address are not private: the report stays readable (finding 4)", () => {
      const of = (a: string) => { const id = endpointIdentity(a); return { ...ctx, hosts: id.hosts, users: [id.user!] }; };
      const text = 'Docker rebuild on ubuntu runner fails; the runner server says git failed\n⚠ docker is not answering at unix:///var/run/docker.sock → sudo systemctl start docker';
      const runner = ['runner', 'example', 'org'].join('.'), server = ['server', 'example', 'org'].join('.');
      for (const a of [`ssh://docker@${runner}`, 'ssh://ubuntu@10.0.0.5', `ssh://git@${server}:22`, 'ssh://root@node', 'ssh://admin@host']) {
        expect(redactForPublic(text, of(a)), a).toBe(text);
      }
      // The whole address is still masked, and a user or a host that is not generic.
      expect(redactForPublic(`ping ${runner}`, of(`ssh://docker@${runner}`))).toBe('ping {host}');
      expect(redactForPublic('Someone on Studio-Laptop', of('ssh://someone@studio-laptop'))).toBe('{user} on {host}');
      // Nor is this machine's own account or name, when it is one of these.
      expect(redactForPublic('Ubuntu on server', { home: '/home/ubuntu', user: 'ubuntu', host: 'server' })).toBe('Ubuntu on server');
    });
    it('masks credentials written as options, plain words and headers (finding 8)', () => {
      const curl = ['curl', '-u', 'pat:hunter2'].join(' ');
      for (const [a, b] of [
        ['--password hunter2xyz', '--password ***'], ['--token abc123def now', '--token *** now'], ['--api-key "abc def"', '--api-key ***'],
        ['password hunter2', 'password ***'], ['the token is abc123.', 'the token is ***.'], ['pass=hunter2', 'pass=***'], ['DB_PASS=hunter', 'DB_PASS=***'], ['pass: hunter2', 'pass: ***'],
        [`${curl} https://x`, 'curl -u ***:*** https://x'], [['curl', '--user', 'pat:hunter2'].join(' '), 'curl --user ***:***'],
        ['Cookie: hb_session=abc.def; other=2', 'Cookie: ***'], ["-H 'cookie: a=b' x", "-H 'cookie: ***' x"], ['Set-Cookie: hb_session=abc.def; Path=/', 'Set-Cookie: ***'], ['hatchabot_session=abc.def; x', 'hatchabot_session=***; x'],
        ['GARDEN_KEY=pl4nt', 'GARDEN_KEY=***'], ['KEY=abc', 'KEY=***'], ['ssh_key=abc', 'ssh_key=***'], ['mysql -u x -phunter2 db', 'mysql -u x -p*** db'], ['mysql -phunter2', 'mysql -p***'], ['sshpass -p hunter2 ssh', 'sshpass -p *** ssh'],
      ] as const) expect(redactForPublic(a, {}), a).toBe(b);
      const keep = ['--password-stdin', '--password $DB_PASSWORD', '--token --verbose', 'the password is wrong', 'password reset failed', 'token expired', 'max token 4096', 'tests pass=12 fail=0', 'pass: ok', 'pass=true', 'docker run -u 1000:1000 x', ['docker', 'run', '-u', 'node:node', 'x'].join(' '), 'monkey=abc', 'key: name', 'passport=x'].join('\n');
      expect(redactForPublic(keep, {})).toBe(keep);
    });
    it('masks a key after a name of two words and a colon, as after the bare name (HB-2165)', () => {
      for (const [a, b] of [
        ['API key: plum7tart9pie', 'API key: ***'], ['api key = plum7tart9pie, then', 'api key = ***, then'], ['The API key is: "plum tart 9 pie".', 'The API key is: ***.'], ['API key=k9', 'API key=***'],
        ['Secret access key: plum7/plum9+pie', 'Secret access key: ***'], ['Private key\uFF1Aplum7tart9pie', 'Private key\uFF1A***'], ['{"error":"bad API key: plum7tart9pie"}', '{"error":"bad API key: ***"}'],
        // A path there is masked as a path, with what follows its space.
        ['private key: /srv/smith2 family/garden key.pem', 'private key: {path}'], ['private key: [/srv/smith2 family/key.pem]', 'private key: [{path}]'], ['encryption key: "C:\\smith2 family\\key.pem"', 'encryption key: "{path}"'],
      ] as const) expect(redactForPublic(a, {}), a).toBe(b);
      for (const keep of ['API key: not set, see Settings', 'invalid API key: HTTP 401', 'API key: 404', 'API key: ${BRAVE_KEY}', 'API keys: 3 of 5 used', 'API key == x9y', 'API key: ***', 'the key: a9b']) expect(redactForPublic(keep, {}), keep).toBe(keep);
    });
    it('masks the code in an invite or reset link (finding 8)', () => {
      const host = ['hatch', 'example', 'org'].join('.');
      for (const [a, b] of [
        ['/?claim=AbCdEfGhIjKl', '/?claim={code}'], [`https://${host}/?claim=AbCdEfGhIjKl&x=1`, `https://${host}/?claim={code}&x=1`], ['/v1/invites/AbCdEfGh', '/v1/invites/{code}'], ['GET /v1/invites/AbCdEfGh/accept', 'GET /v1/invites/{code}/accept'],
        [`https://${host}/join/AbCdEfGh ok`, `https://${host}/join/{code} ok`], ['/join/AbCdEfGh', '/join/{code}'], [`https://${host}/signin/link?t=AbCd`, `https://${host}/signin/link?t={code}`], ['/v1/local-accounts/claim?code=AbCd', '/v1/local-accounts/claim?code={code}'], ['https://x.example/api?key=AbCd&y=1', 'https://x.example/api?key={code}&y=1'],
      ] as const) expect(redactForPublic(a, {}), a).toBe(b);
      const keep = "app.get('/join/:code', h); fetch(`/join/${code}`); '/v1/invites/:code'; /join and /v1/invites";
      expect(redactForPublic(keep, {})).toBe(keep);
    });
    it('every mask holds on a second pass: the draft is masked again as it leaves', () => {
      const c2 = { ...ctx, hosts: ['studio-laptop'], users: ['someone'], names: ['Garden Notes'], people: ['Alice Example', 'Bo'], ids: ['12345'], paths: ['/mnt/bk'] };
      const all = ['/srv/Иванов/семья/taxes.pdf', '/home/pat/Smith Family/taxes/2025.pdf', '~/Family Photos/x', '$HOME/Documents/x', 'C:\\Users\\Pat\\x', '//nas/photos/pat', 'file:///srv/My Folder/x', 'smb://nas/x', '/mnt/bk/2026-10-22/family/x',
        'pat%40example.com', 'josé@example.com', 'someone@studio-laptop', 'openclaw@2026.9.8', 'runtime@sha256:abc', 'ssh://pat:fakepw@mybox:22/x/y', 'ssh://mybox/srv/x', 'tcp://mybox:2376', "Warning: Permanently added 'mybox' (ED25519)", 'Connection to mybox closed.',
        'c-73-1-2-3.hsd1.example.net', 'aa:bb:cc:dd:ee:ff', '+1 555 867 5309', 'telegram user 12345', '203.0.113.7', 'fd00::1', 'mybox.local', 'x.example.ts.net', 'password hunter2', '--token abc123', 'pass=hunter2', ['curl', '--user', 'pat:hunter2'].join(' '), 'Cookie: a=b', '/?claim=AbCd', '/join/AbCd', '/v1/invites/AbCd',
        "Alice's agent", 'Bo said', 'Garden Notes', 'someone', 'studio-laptop', 'https://studio-laptop/a/b', 'http://203.0.113.7:80/a/b', '/home/node/.openclaw/x', "app.get('/join/:code')"];
      for (const a of all) {
        const once = redactForPublic(a, c2);
        expect(redactForPublic(once, c2), a).toBe(once);
      }
      const joined = redactForPublic(all.join('\n'), c2);
      expect(redactForPublic(joined, c2)).toBe(joined);
      // What one mask uncovers is masked in the same call: this path follows a letter until the address is masked.
      expect(redactForPublic('sam@example.org$HOME/Documents/x', c2)).toBe('{email}$HOME/{path}');
      expect(redactForPublic('mybox.local\\\\nas\\photos', c2)).toBe('{host}{path}');
    });
    it('a second pass changes none of it', () => {
      const once = redactForPublic('someone@studio-laptop ssh://x@y tcp://y:1 /srv/a/b ~/Taxes/z /home/pat/x/y 203.0.113.7 {path}/2026-10-20/x', c);
      expect(redactForPublic(once, c)).toBe(once);
    });
  });
});

describe('the second review: what stayed, and what went too far (HB-0405)', () => {
  const table = (rows: ReadonlyArray<readonly [string, string]>, c: object = ctx) => { for (const [a, b] of rows) expect(redactForPublic(a, c), a).toBe(b); };
  const stays = (rows: readonly string[], c: object = ctx) => { for (const a of rows) expect(redactForPublic(a, c), a).toBe(a); };
  it('what docs/field-reports.md says stays and goes', () => {
    stays(['/bin/smith', '/usr/lib/smith/x', '/etc/cron.d/smith', '/v1/agents/smith/logs', '~/.config/smith/x', '/tmp/smith/x', '~/hatchabot/smith/x', 'pass: word', 'pass=12', 'pass=true', 'pass: ok', 'max token 4096', 'name@1.2.3', 'name@2', 'name@latest', 'name@next', 'name@stable', 'name@edge', 'config.local'], {});
    table([['pass=word', 'pass=***'], ['pass=1234', 'pass=***'], ['pass: x9', 'pass: ***'], ['/srv/smith family', '{path} family']], {});
    stays(['jo logged in', 'Li asked'], { users: ['jo'], people: ['Li Wei'] });
    // Each example the doc gives, as it reads there.
    const doc = { home: '/home/samdoe', user: 'samdoe', hosts: ['mybox'], names: ['Finny', 'Recipe Helper'], users: ['will'], people: ['Will Page', 'Rose Brown', 'Bo Li', 'Alma Rocky', 'Bob Fox', 'Taylor Reed', 'Living Room', 'Kitchen Laptop', 'Telegram User', 'Alicia Key', 'Alex 2026'] };
    table([
      ['will page', '{name}'], ['ROSE BROWN', '{name}'], ['bo li', '{name}'], ['alma rocky', '{name}'], ['Living Room', '{name}'], ['Kitchen Laptop', '{name}'], ['Bob', '{name}'], ['bob', '{name}'], ['TAYLOR', '{name}'], ['reed', '{name}'], ['Will', '{name}'], ['Brown', '{name}'], ['in 2026 Alex', 'in 2026 {name}'], ['Alex 2026', '{name}'],
      ['USER=WILL', 'USER={user}'], ['User will', 'User {user}'], ['author=will', 'author={user}'], ['uid=1000(will)', 'uid=1000({user})'], ['-l will', '-l {user}'], ['for will from', 'for {user} from'], ['sudo: will :', 'sudo: {user} :'], ['chown will:will', 'chown {user}:{user}'], ['su - will', 'su - {user}'], ['whoami: will', 'whoami: {user}'], ['id will', 'id {user}'], ['the user will see', 'the user {user} see'],
      ['/srv/Letters to Jane Roe/a.pdf', '{path}'], ['/srv/data could not be opened by lib/app.js', '{path}'], ['/srv/smith family', '{path} family'], ['/srv/Insurance Denied', '{path} Denied'],
      ['http://recipe-helper:8080/a/b', 'http://{name}:8080{path}'], ['http://mybox:8080/Family', 'http://{host}:8080/Family'], ['/v1/files?path=/srv/a/b', '/v1/files?path={path}'], ['/x/y?file=a.pdf', '{path}'], ['/v1/x?file=a.pdf', '/v1/x?file={path}'],
      ['~/.ssh/pat at work.pem', '~/{path}'], ['/usr/lib/smith/JaneRoe.pdf', '/usr/lib/smith/{path}'], ['/etc/ssl/certs/x.pem', '/etc/ssl/certs/{path}'], ['/usr/share/x', '/usr/share/{path}'], ['/proc/1/root/home/x', '/proc/1/root/{path}'],
      ['\\\\NAS', '{path}'], ['\\Device\\x', '{path}'], ['C%3A%5Cx%5Cy', '{path}'], ['s3://a/b', 's3://{path}'], ['vscode://file/a/b', 'vscode://file{path}'], ['$HOME\\x', '$HOME\\{path}'], ['~\\x', '~\\{path}'], ['$env:USERPROFILE\\x', '$env:USERPROFILE\\{path}'], ['-v$PWD/x', '-v$PWD/{path}'], ['mnt-Smith.mount', '{path}.mount'], ['PWD=/srv/a/b', 'PWD={path}'],
      ['groups=1000(will)', 'groups=1000({user})'], ['-vD:\\x\\y', '-v{path}'], [String.raw`"\/srv\/Smith\/x.pdf"`, '"{path}"'], ['/srv/Smith*Family/x.pdf', '{path}'], ['/srv/logs/*.log', '{path}'],
      ['/srv/Smith|Jones/x.pdf', '{path}|Jones/x.pdf'], ['/srv/x.conf: permission denied while saving backup.tar', '{path}: permission denied while saving backup.tar'], ['token: /srv/Smith Family/x.pdf', 'token: ***'],
      ['?path=~%2Fx', '?path={path}'], ['--mount type=bind,source=/srv/a/b,target=/data', '--mount type=bind,source={path},target=/data'],
      ['/srv/archive,owner=Smith/x.pdf', '{path}'], ['token: [/srv/Smith Family/x.pdf]', 'token: [***]'], ['token: /srv/x/key.pem failed while saving backup.tar', 'token: *** failed while saving backup.tar'],
      ['/srv/Archive.zip: Smith/x.pdf', '{path}'], ['groups=1000(will),27(sudo)', 'groups=1000({user}),27(sudo)'], ['?path=~%252Fx', '?path={path}'],
      ['--mount "type=bind,source=/srv/Smith Family/x,target=/data"', '--mount "type=bind,source={path},target=/data"'], [String.raw`"path=\/srv\/Smith\/x.pdf"`, '"path={path}"'],
    ], doc);
    stays(['it will fail', 'a brown fox', 'rose', 'jack', 'bill', 'page', 'max', 'mark', 'living room', 'Telegram User', 'telegram user', 'Key', 'http://mybox2:2375', '/v1.41/containers', '/v1/hosts', "'/join/:code'", '~/.ssh/known_hosts.old', '~/.ssh/environment', '~/.ssh/rc', '~/.ssh/id_rsa.pub', '/usr/lib/smith/x', '/srv', 'BROWN', 'MAX', 'hf_transfer'], doc);
  });
  it('every new mask holds on a second pass', () => {
    const c = { ...ctx, hosts: ['studio-laptop'], users: ['will'], people: ['Bo Li', "Mary O'Brien"] };
    const all = ['https://studio-laptop:8443/Smith/Taxes/x', 'http://[fd00::1]:8080/a/b', '-v/srv/Smith/x:/data', '\\\\?\\C:\\Users\\Jane Doe\\x', '%APPDATA%\\Smith Family\\x', '$PWD/Smith/x', '/proc/1/root/home/marta/x', '/var/lib/docker/overlay2/a/merged/home/marta/x', '/etc/ssl/certs/smith.pem', '/etc/docker/certs.d/registry.example/ca.crt', '/usr/share/Smith Family/x', '/usr/src/app/Smith/x', '/Library/Logs/Smith Family/x.log', 'unix:///var/run/marta/x.sock', '"/usr/share/Smith Family/x"', '~/hatchabot/Smith/x', '~/hatchabot-data/photos/x.jpg', '$HOME/hatchabot/Smith/x', "O'Brien said", 'Bo Li asked', 'x%20Bo%20Li%20y', 'user=will', `${'-'.repeat(5)}BEGIN X${'-'.repeat(5)}\nabc`, 'pass=123456', '/srv/x ERROR Something'];
    for (const a of all) {
      const once = redactForPublic(a, c);
      expect(redactForPublic(once, c), a).toBe(once);
    }
    const joined = redactForPublic(all.join('\n'), c);
    expect(redactForPublic(joined, c)).toBe(joined);
  });
  describe('a port after a masked machine (P1)', () => {
    it('a folder on a masked machine with a port', () => {
      const c = { ...ctx, hosts: ['studio-laptop'] };
      table([
        ['https://studio-laptop/Smith/Taxes/2025.pdf', 'https://{host}{path}'],
        ['https://studio-laptop:8443/Smith/Taxes/2025.pdf', 'https://{host}:8443{path}'],
        ['http://192.168.1.10:8080/Smith/Taxes/2025.pdf', 'http://{private-ip}:8080{path}'],
        ['http://nas.local:5000/Smith/Taxes/x', 'http://{host}:5000{path}'],
        ['http://box.tail1234.ts.net:8080/Smith/Taxes/x', 'http://{tailnet-host}:8080{path}'],
        ['http://[fd00::1]:8080/Smith/Taxes/x', 'http://[{private-ip}]:8080{path}'],
        ['http://203.0.113.7:80/a/b', 'http://{ip}:80{path}'],
        ['https://old-nas.lan:8443/v1/hosts/abc and http://10.0.0.5:8091/health', 'https://{host}:8443/v1/hosts/abc and http://{private-ip}:8091/health'],
      ], c);
    });
  });
  describe('other ways a path is written (P8)', () => {
    it('path forms', () => {
      table([
        ['-v/srv/Smith/x:/data', '-v{path}:/data'], ['-L/home/marta/lib', '-L{path}'], ['gcc -I/srv/Smith/inc x.c', 'gcc -I{path} x.c'],
        ['\\\\?\\C:\\Users\\Jane Doe\\x', '{path}'], ['\\\\.\\C:\\Users\\Jane\\x', '{path}'], ['\\\\?\\UNC\\nas\\share\\x', '{path}'], ['\\Users\\Jane\\x', '{path}'],
        ['%APPDATA%\\Smith\\x', '%APPDATA%\\{path}'], ['%LOCALAPPDATA%\\Smith\\x', '%LOCALAPPDATA%\\{path}'], ['%HOMEPATH%\\Smith\\x', '%HOMEPATH%\\{path}'], ['%APPDATA%\\Smith Family\\x', '%APPDATA%\\{path}'],
        ['$PWD/Smith/x', '$PWD/{path}'], ['${PWD}/Smith/x', '${PWD}/{path}'], ['$XDG_CONFIG_HOME/Smith/x', '$XDG_CONFIG_HOME/{path}'],
      ]);
      stays(['x-y/foo/bar', 'a -b c/d', '\\n and \\t and "\\nfoo\\nbar"', '$1/x', '50%/60%', '--- a/src/x.ts']);
    });
  });
  describe('a system folder keeps no personal tail (P4)', () => {
    it('kept folders keep no personal tail', () => {
      table([
        ['/var/lib/docker/overlay2/abc/merged/home/marta/x.txt', '/var/lib/docker/overlay2/abc/merged/{path}'],
        ['/proc/1/root/home/marta/x.pdf', '/proc/1/root/{path}'],
        ['/proc/1/cwd/srv/marta/x', '/proc/1/cwd/{path}'],
        ['/etc/ssl/certs/smith-family.example.pem', '/etc/ssl/certs/{path}'],
        ['/etc/ssl/private/smith-family.example.key', '/etc/ssl/private/{path}'],
        ['/etc/docker/certs.d/registry.smith-family.example/ca.crt', '/etc/docker/certs.d/{path}'],
        ['/usr/share/Smith Family/x', '/usr/share/{path}'],
        ['/usr/src/app/Smith/x', '/usr/src/app/{path}'],
        ['/Library/Logs/Smith Family/x.log', '/Library/Logs/{path}'],
        ['/run/systemd/users/marta', '/run/systemd/{path}'],
        ['/usr/lib/home/marta/x', '/usr/lib/{path}'],
        ['/usr/lib/python3/Users/marta/x', '/usr/lib/python3/{path}'],
        ['/usr/share/marta/secrets.txt', '/usr/share/{path}'],
        ['/etc/ssh/marta_key', '/etc/ssh/{path}'],
        ['/etc/default/marta', '/etc/default/{path}'],
        ['/etc/sudoers.d/marta', '/etc/sudoers.d/{path}'],
        ['/etc/systemd/system/marta-backup.service', '/etc/systemd/system/{path}'],
        ['/var/run/marta/x.sock', '/var/run/{path}'],
        ['/run/user/1000/marta/x', '/run/user/1000/{path}'],
        ['/Library/Preferences/com.smith-family.x.plist', '/Library/Preferences/{path}'],
        ['/usr/lib/Иванов/x', '/usr/lib/{path}'],
        ['/usr/lib/%2e%2e/%2e%2e/srv/Smith', '{path}'],
        ['"/usr/share/Smith Family/x"', '"/usr/share/{path}"'],
        ['unix:///var/run/marta/x.sock', 'unix:///var/run/{path}'],
      ]);
      stays([
        '/usr/lib/node_modules/openclaw/dist/x.js:12:3', '/usr/lib/python3/dist-packages/foo/Bar.py', '/usr/lib/x/private/y.js', '/usr/include/linux/fs.h',
        '/usr/share/zoneinfo/America/New_York', '/usr/share/doc/docker/README.md', '/usr/share/ca-certificates/x.crt', '/usr/src/app/dist/index.js:3:1', '/usr/src/app/README.md', '/usr/src/app',
        '/var/lib/docker/overlay2/ab/merged', '/var/lib/docker/containers/abc/abc-json.log', '/proc/1/root', '/proc/self/fd/3', '/proc/1/status', '/proc/meminfo', '/sys/fs/cgroup/user.slice/user-1000.slice/x',
        '/etc/ssl/certs/ca-certificates.crt', '/etc/ssl/certs', '/etc/ssl/openssl.cnf', '/etc/docker/daemon.json', '/etc/docker/certs.d', '/etc/ssh/sshd_config', '/etc/ssh/sshd_config.d/50-cloud-init.conf', '/etc/ssh/ssh_host_ed25519_key.pub',
        '/etc/systemd/system/hatchabot.service', '/etc/systemd/system/docker.service.d/override.conf', '/etc/default/docker', '/etc/apt/sources.list.d/docker.list', '/etc/containerd/config.toml',
        '/run/user/1000/docker.sock', '/run/docker/x.sock', '/run/containerd/containerd.sock', '/run/systemd/users/1000', '/run/systemd/private', '/var/run/docker.sock', '/var/run/docker/x', '/dev/shm/x', '/dev/null', '/dev/sda1',
        '/Library/Logs/DiagnosticReports/x.crash', '/Library/LaunchDaemons/com.docker.vmnetd.plist', '/Library/Frameworks/Python.framework/Versions/3.12/x', '/Applications/Docker.app/Contents/Resources/bin/docker', '/opt/homebrew/Cellar/node/22/bin/node', '/nix/store/abc-node/bin/node',
        '/v1/hosts/abc', '/v1/invites/{code}/accept', '/api/x/y', '/bin/sh', '/usr/bin/env', '/usr/local/bin/node',
      ]);
    });
  });
  describe("this app's folders and /app/ (P5)", () => {
    it('app folders', () => {
      table([
        ['~/hatchabot/Smith/Taxes/2025.pdf', '~/hatchabot/{path}'],
        ['~/hatchabot-data/photos/marta.jpg', '~/hatchabot-data/{path}'],
        ['~/hatchabot-data/marta.jpg', '~/hatchabot-data/{path}'],
        ['~/hatchabot-data/marta/notes', '~/hatchabot-data/{path}'],
        ['~/hatchabot-backups/Smith/x', '~/hatchabot-backups/{path}'],
        ['/home/pat/hatchabot/family/taxes/x', '~/hatchabot/{path}'],
        ['$HOME/hatchabot/Smith/x', '$HOME/hatchabot/{path}'],
        ['/app/Smith/Taxes/2025.pdf', '{path}'],
        ['/app/family/taxes/x', '{path}'],
        ['/app/x/2025.pdf', '{path}'],
      ]);
      stays(['/app/README.md', '/app/LICENSE', '/app/Dockerfile', '/app/dist/index.js:12:3', '/app/dist/Foo.js', '/app/node_modules/Foo/Bar/x.js', '~/hatchabot/docs/README.md', '~/hatchabot/src/x.ts', '~/hatchabot-data/x', '~/hatchabot-prod/x', '~/hatchabot-prod/dist/index.js']);
    });
  });
  describe("only ssh's own key names (P7)", () => {
    it('ssh names', () => {
      table([['~/.ssh/id_marta_smith.pub', '~/{path}'], ['~/.ssh/id_marta', '~/{path}'], ['/home/pat/.ssh/id_marta_smith', '~/{path}']]);
      stays(['~/.ssh/id_rsa', '~/.ssh/id_rsa.pub', '~/.ssh/id_ed25519', '~/.ssh/id_ed25519.pub', '~/.ssh/id_ecdsa', '~/.ssh/id_dsa.pub']);
    });
  });
  describe('a sentence after a path stays (P10)', () => {
    it('sentences after a path', () => {
      table([
        ['/srv/app/x.log ERROR Something Went Wrong In Module Loader Please Check Logs', '{path} ERROR Something Went Wrong In Module Loader Please Check Logs'],
        ['/srv/app/x.log Something Went Wrong In Module Loader Please Check Logs', '{path} Something Went Wrong In Module Loader Please Check Logs'],
        // A sentence that names a second path goes with the first: nothing tells it from "Insurance Denied Claims/x.pdf" (third review).
        ['/srv/data could not be opened by lib/app.js', '{path}'],
        ['Failed to read /srv/app/config.json Status: 500', 'Failed to read {path} Status: 500'],
        ['/srv/data Status: 500', '{path} Status: 500'],
        ['Error at /app/dist/server.js while reading package.json and more text here', 'Error at {path} and more text here'],
        ['/tmp/build.log see config.json please', '{path} please'],
        ['~/hatchabot/x.log then read config.json', '~/hatchabot/{path}'],
        ['/srv/a.txt\tERROR\tFailed\tThing', '{path}\tERROR\tFailed\tThing'],
        ['/srv/app/x.log 500 Internal', '{path} 500 Internal'],
        // The run is capped.
        ['/srv/a/b One Two Three Four Five Six Seven Eight', '{path} Seven Eight'],
        // Leaks stay masked.
        ['/home/samdoe/Smith Family/taxes/2025.pdf', '{path}'], ['/Users/Pat Smith Jr/Docs/x', '{path}'], ['/home/samdoe/Tax Return Smith.pdf', '{path}'],
        ['/srv/Smith and Jones/x', '{path}'], ['/srv/Smith and Jones failed', '{path} failed'], ['/srv/Mom and Dad/taxes.pdf', '{path}'], ['/srv/Smith Jones: denied', '{path}: denied'], ['/srv/SMITH FAMILY/x', '{path}'],
        ['/srv/Mt. Smith/x', '{path}'], ['/srv/Lord of the Rings/x', '{path}'], ['/srv/x Failed Attempts/y', '{path}'],
      ]);
    });
  });
  describe("a member's name in every shape (P2)", () => {
    it('names of 2-letter parts', () => {
      table([['Bo Li, Li Na, Wu Di asked', '{name}, {name}, {name} asked']], { people: ['Bo Li', 'Li Na', 'Wu Di'] });
      // Whole, in any case: only a name that says it is no person goes only as written (third review).
      table([['bo li and li na; to do', '{name} and {name}; to do']], { people: ['Bo Li', 'Li Na', 'Wu Di', 'To Do'] });
    });
    it('apostrophe surname', () => {
      table([["O'Brien said", '{name} said'], ['O’Brien said', '{name} said'], ["o'brien said", '{name} said'], ["Mary O'Brien said", '{name} said'], ["O'Brien's car", "{name}'s car"], ['Brien said', '{name} said']], { people: ["Mary O'Brien"] });
    });
  });
  describe("a name after a URL's escape (P9)", () => {
    it('after %20', () => {
      const c = { user: 'samdoe', names: ['Garden Helper'], people: ['Alice Example'] };
      table([['Hello%20Alice', 'Hello%20{name}'], ['Hello%20Alice%20there', 'Hello%20{name}%20there'], ['x%20Garden%20Helper%20y', 'x%20{name}%20y'], ['x%20samdoe%20y', 'x%20{user}%20y'], ['a%2CAlice', 'a%2C{name}']], c);
    });
  });
  describe('everyday words are not names (P11)', () => {
    it('usernames that are everyday words', () => {
      const c = { users: ['will', 'max', 'page'] };
      stays(['it will fail with max_tokens on this page'], c);
      table([['user=will and USER=max, uid=1000(page) -l will', 'user={user} and USER={user}, uid=1000({user}) -l {user}'], ['/home/will/x and will@box', '{path} and {user}@{host}']], c);
      table([['Will said it will fail', '{user} said it will fail']], { users: ['Will'] });
    });
    it('free-text member names', () => {
      stays(['the telegram bot in the chat group, living room, and account'], { people: ['Telegram User', 'Chat Group', 'Living Room', 'Family Account'] });
      table([['Living Room is cold', '{name} is cold'], ['Telegram bot, Telegram User', 'Telegram bot, Telegram User']], { people: ['Telegram User', 'Living Room'] });
      table([['sam at github.org asked, an org', '{name} at github.org asked, an org']], { people: ['sam@example.org'] });
      table([['Alex at 2026-10-05, v2026.9.8', '{name} at 2026-10-05, v2026.9.8'], ['Alex 2026 asked', '{name} asked']], { people: ['Alex 2026'] });
      stays(['room 101 and 2026-10-05'], { people: ['Room 101'], users: ['2026'] });
    });
  });
  describe('a key goes whole (P3)', () => {
    // Whole-looking blocks, built at run time from a short repeated made-up piece, so nothing in the tree is shaped like a key.
    const line = 'AbC1+dE2/'.repeat(7);
    const dashes = '-'.repeat(5);
    const block = (label: string, body: string, end = true) => `${dashes}BEGIN ${label}${dashes}\n${body}${end ? `\n${dashes}END ${label}${dashes}` : ''}`;
    it('a key block goes whole', () => {
      table([
        [`x\n${block('RSA PRIVATE KEY', `${line}\n${line}`)}\ny`, 'x\n{key}\ny'],
        [`${block('OPENSSH PRIVATE KEY', 'abc\ndef')}`, '{key}'],
        [`${block('CERTIFICATE', line)}`, '{key}'],
        [`${block('RSA PRIVATE KEY', `${line}\n${line}`, false)}`, '{key}'],
        [`${block('RSA PRIVATE KEY', `${line}\nab`, false)}\nthe next line stays`, '{key}\nthe next line stays'],
        [`${block('PRIVATE KEY', 'Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,ABC\n\n' + line, false)}\nnext words`, '{key}\nnext words'],
        [`"${dashes}BEGIN PRIVATE KEY${dashes}\\n${line}\\n${line}\\n${dashes}END PRIVATE KEY${dashes}\\n"`, '"{key}\\n"'],
        [`${dashes}BEGIN PRIVATE KEY${dashes}\\n${line}\\n${line}`, '{key}'],
        [`${dashes}BEGIN PRIVATE KEY${dashes} ${line} ${line}`, '{key}'],
        [`${block('A KEY', line, false)}\n\n${block('B KEY', line)}\nz`, '{key}\n\n{key}\nz'],
      ]);
      stays(['see BEGIN and END', '-----', 'wrong header, want PEM']);
      table([[`expected ${dashes}BEGIN X${dashes} first, then words`, 'expected {key} first, then words']]);
    });
    it('long base64 with + and /', () => {
      table([[`blob ${line} end`, 'blob *** end'], [`blob ${line}== end`, 'blob *** end'], [`x=${line}`, 'x=***']]);
      stays(['/usr/lib/node/modules/openclaw/dist/some/long/plain/path/here/and/more/of/it', 'see src/orchestrator/problemReport/SomeLongerName/AnotherLongName/Thing']);
    });
  });
  describe('credentials as the panel says (P6)', () => {
    it('credentials', () => {
      table([['pass=123456', 'pass=***'], ['DB_PASS=123456', 'DB_PASS=***'], ['MYSQL_PASS=true', 'MYSQL_PASS=***'], ['PASS: secret', 'PASS: ***'], ['db_pass: secret', 'db_pass: ***'], ['password 123456', 'password ***'], ['passwd 9876', 'passwd ***'], ['pass: 123456', 'pass: ***']], {});
      stays(['tests pass=12 fail=0', 'pass: ok', 'pass=true', 'PASS: ok', 'PASS: 12', 'test_pass=12', 'total_pass=12', 'max token 4096', 'password 3', 'pass: secret', 'password swordfish'], {});
    });
  });
  describe('a code fence after a prompt stays', () => {
    it('fence kept', () => { expect(redactForPublic('```\nEnter Password:\n```\n\nnext', {})).toBe('```\nEnter Password:\n```\n\nnext'); });
  });
  describe('what is not a host, a phone or a password (P12)', () => {
    it('false positives', () => {
      stays(['openssl-1.1.1-8.el8.noarch', 'foo-1.2.3-4.fc39.noarch.rpm', 'img-1-2-3-4.example.png', 'config.local', 'settings.lan', 'sizes 512 256 1024 2048', 'mysql is down, try docker run -p3306:3306', 'mysql: docker run -p127.0.0.1:3306:3306 x'], {});
      table([['c-73-1-2-3.hsd1.ca.example.net', '{host}'], ['203.0.113.5.nip.io', '{host}'], ['mybox.local', '{host}'], ['call 555 867 5309 now', 'call {phone} now'], ['1 555 867 5309', '1 {phone}'], ['mysql -p123456 db', 'mysql -p*** db']], {});
    });
  });
  describe('a scheme is not a host (P13)', () => {
    it('endpointIdentity', () => {
      expect(endpointIdentity('tcp://:2375')).toEqual({ hosts: [] });
      expect(endpointIdentity('tcp:///x')).toEqual({ hosts: [] });
      expect(endpointIdentity('ssh://')).toEqual({ hosts: [] });
      expect(endpointIdentity('sam@old-nas:22')).toEqual({ user: 'sam', hosts: ['old-nas'] });
      expect(endpointIdentity('old-nas:2375')).toEqual({ hosts: ['old-nas'] });
      stays(['tcp is fine, ssh too'], { hosts: ['tcp', 'ssh'] });
    });
  });
});

// The reviewer's table: each of these went public after the masks were made less eager to save report text.
describe('the last read before the release (HB-0405)', () => {
  it('a quoted name and a quoted value, as JSON or a hash writes them', () => {
    for (const [a, b] of [
      ['{"DB_PASS":"made-up-1"}', '{"DB_PASS":"***"}'],
      ['"GARDEN_KEY": "made-up-1",', '"GARDEN_KEY": "***",'],
      ['{"auth":{"user":"quincy","pass":"made-up"}}', '{"auth":{"user":"quincy","pass":"***"}}'],
      [String.raw`{\"DB_PASS\":\"made-up-1\"}`, String.raw`{\"DB_PASS\":\"***\"}`],
      [`'pass' => 'made-up'`, `'pass' => '***'`],
    ] as const) expect(redactForPublic(a, {}), a).toBe(b);
    for (const a of ['"test_pass":"12"', '"pass":"true"', '"monkey":"banana"', '"key":"name"']) expect(redactForPublic(a, {}), a).toBe(a);
    expect(redactForPublic('{"DB_PASS":"Made*up9","pass":"{made}9"}', {})).toBe('{"DB_PASS":"***","pass":"***"}');
  });
  it('a run of backslashes or quotes does not stall the server', () => {
    for (const hostile of ['\\'.repeat(60_000), '\\"'.repeat(30_000), '\\\\"'.repeat(20_000), '"\\'.repeat(30_000), `${'\\'.repeat(59_990)}"pass":"x"`, '\\"pass\\":\\"'.repeat(5_000), `'pass'=>'`.repeat(6_000)]) {
      expect(cpuMs(() => redactForPublic(hostile, {}), 2_000), hostile.slice(0, 12)).toBeLessThan(2_000);
    }
  });
  it('a whole name, when a username is one of its parts', () => {
    const x = { users: ['bob', 'rosa'], people: ['Bob Brown', 'Rosa King'] };
    for (const [a, b] of [['bob brown wrote this', '{name} wrote this'], ['BOB BROWN', '{name}'], ['bob-brown', '{name}'], ['rosa king', '{name}'], ['bob wrote this', '{user} wrote this']] as const) {
      expect(redactForPublic(a, x), a).toBe(b);
    }
  });
  it('a banner is not a key that lost its dashes', () => {
    expect(redactForPublic('---BEGIN STACK---\nError: boom\n---END STACK---', {})).toBe('---BEGIN STACK---\nError: boom\n---END STACK---');
    expect(redactForPublic('--BEGIN TRANSACTION', {})).toBe('--BEGIN TRANSACTION');
    expect(redactForPublic('---BEGIN RSA PRIVATE KEY-----', {})).toBe('{key}');
    expect(redactForPublic('--BEGIN AGE ENCRYPTED FILE', {})).toBe('{key}');
  });
});

describe('the third review: a leak is worse than a lost word (HB-0405)', () => {
  const c = { home: '/home/samdoe', user: 'samdoe', host: 'spark-box', users: ['pat'], hosts: ['mybox', 'studio-laptop', 'studio'], names: ['Recipe Helper', 'Finny'], people: ['Jane Doe'] };
  const table = (rows: ReadonlyArray<readonly [string, string]>, x: object = c) => { for (const [a, b] of rows) expect(redactForPublic(a, x), a).toBe(b); };
  const stays = (rows: readonly string[], x: object = c) => { for (const a of rows) expect(redactForPublic(a, x), a).toBe(a); };
  describe('M2, m11, m13: a whole name goes in any case, whatever its parts', () => {
    const p = { ...c, people: ['Will Page', 'Rose Brown', 'Bob Fox', 'Jack Hall', 'Mary Page', 'Taylor Reed', 'Living Room', 'Alicia Key', 'Alma Rocky', 'Mac Box', 'Ned Slack', 'Kitchen Laptop'] };
    it('every part on the everyday list', () => {
      table([
        ['will page asked', '{name} asked'], ['WILL PAGE asked', '{name} asked'], ['Will Page asked', '{name} asked'], ['will-page', '{name}'], ['will.page', '{name}'], ['Will+Page', '{name}'], ['will_page', '{name}'], ['Will%20Page', '{name}'],
        ['rose brown', '{name}'], ['ROSE BROWN', '{name}'], ['bob fox', '{name}'], ['BOB FOX', '{name}'], ['jack hall', '{name}'], ['mary page', '{name}'],
      ], p);
    });
    it('a part alone: only a really everyday word stays in lowercase', () => {
      table([['Bob', '{name}'], ['bob wrote', '{name} wrote'], ['BOB', '{name}'], ['Taylor', '{name}'], ['taylor', '{name}'], ['TAYLOR', '{name}'], ['reed', '{name}'], ['Rose', '{name}'], ['Jack', '{name}'], ['Will', '{name}'], ['Page', '{name}'], ['Fox', '{name}']], p);
      stays(['rose', 'jack', 'it will fail', 'page not found', 'a brown fox in the hall', 'ROSE', 'JACK'], p);
    });
    it('a default name, and nothing else, goes only as written', () => {
      table([['Living Room is cold', '{name} is cold'], ['Kitchen Laptop is off', '{name} is off']], p);
      stays(['the living room is cold', 'LIVING ROOM', 'telegram user', 'Telegram User'], { ...p, people: [...p.people, 'Telegram User'] });
    });
    it('both parts generic: the whole is masked, each alone stays', () => {
      table([['Alma Rocky wrote', '{name} wrote'], ['alma rocky', '{name}'], ['Mac Box', '{name}'], ['mac box', '{name}'], ['Ned Slack', '{name}']], p);
      stays(['Alma', 'Rocky', 'Mac', 'Box', 'Slack'], p);
    });
    it('a mask is never a name', () => {
      const dashes = '-'.repeat(5);
      table([[`${dashes}BEGIN RSA PRIVATE KEY${dashes}\nabc\n${dashes}END RSA PRIVATE KEY${dashes}`, '{key}'], ['Alicia Key', '{name}']], p);
      stays(['{key}', 'key', 'Key'], p);
      stays(['{key}'], { names: ['Key'] });
    });
  });
  describe('M3: a username that is also a first name, or a common word', () => {
    const bob = { home: '/home/bob', user: 'bob', host: 'box2' };
    const will = { home: '/home/will', user: 'will', host: 'box2' };
    it('only a truly common word gets the careful treatment: any other goes in any case', () => {
      table([
        ['Failed password for bob from 203.0.113.9 port 22 ssh2', 'Failed password for {user} from {ip} port 22 ssh2'],
        ['Accepted publickey for bob from 203.0.113.9', 'Accepted publickey for {user} from {ip}'],
        ['sudo: bob : TTY=pts/0 ; COMMAND=/bin/ls', 'sudo: {user} : TTY=pts/0 ; COMMAND=/bin/ls'],
        ['-rw------- 1 bob bob 12 Nov 5 x.txt', '-rw------- 1 {user} {user} 12 Nov 5 x.txt'],
        ['chown bob:bob /srv/x', 'chown {user}:{user} {path}'],
        ['su - bob', 'su - {user}'], ['whoami: bob', 'whoami: {user}'], ['Bob', '{user}'], ['BOB', '{user}'], ['bob', '{user}'],
      ], bob);
    });
    it('a common word is masked on every line that says it is a user, in any case', () => {
      table([
        ['Failed password for will from 203.0.113.9 port 22 ssh2', 'Failed password for {user} from {ip} port 22 ssh2'],
        ['Accepted publickey for WILL from 203.0.113.9', 'Accepted publickey for {user} from {ip}'],
        ['session opened for user will(uid=1000) by (uid=0)', 'session opened for user {user}(uid=1000) by (uid=0)'],
        ['session opened for user root(uid=0) by will(uid=1000)', 'session opened for user root(uid=0) by {user}(uid=1000)'],
        ['sudo: will : TTY=pts/0 ; PWD=/home/will/x ; USER=root ; COMMAND=/bin/ls', 'sudo: {user} : TTY=pts/0 ; PWD=~/{path} ; USER=root ; COMMAND=/bin/ls'],
        ['Nov 05 12:01:02 box2 sudo[12]: will : TTY=pts/0', 'Nov 05 12:01:02 {host} sudo[12]: {user} : TTY=pts/0'],
        ['-rw------- 1 will will 12 Nov 5 x.txt', '-rw------- 1 {user} {user} 12 Nov 5 x.txt'],
        ['drwxr-xr-x 2 root will 4096 Nov 5 x', 'drwxr-xr-x 2 root {user} 4096 Nov 5 x'],
        ['chown will:will /srv/x/y', 'chown {user}:{user} {path}'], ['chown -R WILL /srv/x/y', 'chown -R {user} {path}'], ['chgrp will x', 'chgrp {user} x'],
        ['su - will', 'su - {user}'], ['su will', 'su {user}'], ['su -l will', 'su -l {user}'],
        ['whoami: will', 'whoami: {user}'], ['author=will', 'author={user}'], ['Author: will', 'Author: {user}'],
        ['id will', 'id {user}'], ['$ id -u will', '$ id -u {user}'], ['id: ‘will’: no such user', 'id: ‘{user}’: no such user'],
        ['USER=will', 'USER={user}'], ['USER=WILL', 'USER={user}'], ['SUDO_USER=will', 'SUDO_USER={user}'], ['User will', 'User {user}'], ['user will', 'user {user}'], ['USER WILL', 'USER {user}'],
        ['uid=1000(will) gid=1000(will)', 'uid=1000({user}) gid=1000({user})'], ['ssh -l will x', 'ssh -l {user} x'], ['docker exec -u will x', 'docker exec -u {user} x'], ['sudo -iu will x', 'sudo -iu {user} x'],
        ['usermod -aG docker will', 'usermod -aG docker {user}'], ['will pts/0 2026-11-05', '{user} pts/0 2026-11-05'],
      ], will);
      stays(['it will fail', 'Will said', 'WILL', 'the id will change', 'files for will be here'], will);
    });
    it('a common word with a capital goes as written too', () => {
      table([['Will said it will fail', '{user} said it will fail'], ['USER=will', 'USER={user}']], { home: '/home/Will', user: 'Will' });
    });
  });
  describe('M4: PWD= holds a folder, with or without a space', () => {
    it('the whole path is masked and the rest of the line stays readable', () => {
      table([
        ['sudo[1]: samdoe : TTY=pts/0 ; PWD=/home/samdoe/Smith Family/taxes ; USER=root ; COMMAND=/bin/ls', 'sudo[1]: {user} : TTY=pts/0 ; PWD=~/{path} ; USER=root ; COMMAND=/bin/ls'],
        ['Nov 05 12:01:02 spark-box sudo[123]: samdoe : TTY=pts/0 ; PWD=/home/samdoe/Tax Docs ; USER=root ; COMMAND=/usr/bin/ls /srv/Smith Family/x', 'Nov 05 12:01:02 {host} sudo[123]: {user} : TTY=pts/0 ; PWD=~/{path} ; USER=root ; COMMAND=/usr/bin/ls {path}'],
        ['PWD=/srv/Smith Family/Jane Roe.pdf', 'PWD={path}'],
        ['OLDPWD=/srv/Smith Family/x', 'OLDPWD={path}'],
        ['PWD=~/Smith Family/x', 'PWD=~/{path}'],
        ['PWD="/srv/Smith Family/x"', 'PWD="{path}"'],
        ['"PWD": "/srv/Smith Family/x"', '"PWD": "***"'],
      ]);
    });
    it('anything else named pwd is still a password', () => {
      table([['pwd=hunter2', 'pwd=***'], ['PWD=hunter2', 'PWD=***'], ['DB_PWD=hunter2', 'DB_PWD=***'], ['DB_PWD=/hunter2', 'DB_PWD=***'], ['pwd=/hunter2', 'pwd=***'], ['Pwd=/hunter2;', 'Pwd=***;'], ['PASSWORD=/srv/x', 'PASSWORD=***']]);
    });
  });
  describe('m1, m12: a kept folder keeps nothing that looks personal', () => {
    it('in a folder of libraries and shared files', () => {
      table([
        ['/usr/share/nginx/html/Family/Taxes/2025.pdf', '/usr/share/nginx/html/{path}'],
        ['/usr/share/doc/Jane-Roe-Taxes/2025.pdf', '/usr/share/doc/{path}'],
        ['/usr/share/doc/JaneRoe/x.txt', '/usr/share/doc/{path}'],
        ['/usr/share/fonts/Jane Roe.ttf', '/usr/share/fonts/{path}'],
        ['/usr/lib/smith/JaneRoe.pdf', '/usr/lib/smith/{path}'],
        ['/usr/local/lib/foo/JaneRoe/x.txt', '/usr/local/lib/foo/{path}'],
        ['/usr/lib/foo/photo.jpg', '/usr/lib/foo/{path}'],
        ['/etc/cron.d/x.pdf', '/etc/cron.d/{path}'],
        ['/opt/homebrew/Cellar/Jane Roe/x', '/opt/homebrew/Cellar/{path}'],
        ['/usr/lib/.%2e/srv/Smith', '{path}'],
      ]);
      stays(['/usr/share/zoneinfo/America/New_York', '/usr/share/fonts/truetype/DejaVu/DejaVuSans.ttf', '/usr/share/doc/docker/README.md', '/usr/lib/python3/dist-packages/PIL/Image.py', '/usr/lib/node_modules/Foo/Bar/x.js', '/usr/lib/x86_64-linux-gnu/libGL.so.1', '/usr/lib/foo/Bar.py', '/usr/local/lib/python3.12/site-packages/Foo/x.txt']);
    });
    it('m12: a dotted API version is a route, and a path of CamelCase words is not base64', () => {
      table([['http://10.0.0.5:2375/v1.41/containers/json', 'http://{private-ip}:2375/v1.41/containers/json']]);
      stays(['/v1.41/containers/json', '/v1/agents/AbCd/logs', 'src/Components/SomeVeryLongComponentName/AnotherVeryLongFileName2/Index3.tsx']);
    });
  });
  describe('m2: a path or a file in a query', () => {
    it('on a kept route, the route stays and the value goes', () => {
      table([
        ['GET /v1/agents/abc/fs/file?path=/workspace/Smith/RoeTaxes.pdf 500', 'GET /v1/agents/abc/fs/file?path={path} 500'],
        ['GET /v1/agents/abc/fs?path=/workspace/Smith%20Family/x 500', 'GET /v1/agents/abc/fs?path={path} 500'],
        ['GET /v1/agents/abc/fs/file?path=Taxes%2FJane%20Roe.pdf 500', 'GET /v1/agents/abc/fs/file?path={path} 500'],
        ['GET /api/download?file=/mnt/Smith/Taxes.pdf&user=jane HTTP/1.1', 'GET /api/download?file={path} HTTP/1.1'],
        ['GET /v1/files?path=/srv/Smith Family/x.pdf HTTP/1.1', 'GET /v1/files?path={path} HTTP/1.1'],
        ['"/v1/files?path=/srv/Smith/x.pdf"', '"/v1/files?path={path}"'],
        ['http://mybox:3000/v1/agents/abc/fs?path=/workspace/Smith/Roe.pdf', 'http://{host}:3000/v1/agents/abc/fs?path={path}'],
        ['GET /v1/agents/abc/fs/file?path=Smith%20Family%2FTaxes%2FJane%20Roe.pdf 500', 'GET /v1/agents/abc/fs/file?path={path} 500'],
        ['/v1/x?file=Taxes.pdf&y=1', '/v1/x?file={path}&y=1'],
        ['/v1/x?next=/login', '/v1/x?next={path}'],
        ['https://example.org/x?path=/home/samdoe/Smith%20Family/x', 'https://example.org/x?path=~/{path}'],
        ['https://example.org/x?file=a%5Cb&y=1', 'https://example.org/x?file={path}&y=1'],
      ]);
      stays(['/v1/x?limit=5&all=1', '/v1/x?format=json', '/v1/x?v=1.2.3', 'https://github.com/hatchabot/hatchabot/issues/new?labels=field-report']);
    });
  });
  describe('m5: a folder on a masked machine, with or without a port', () => {
    it('whatever mask the machine has', () => {
      table([
        ['http://recipe-helper:8080/Family/Taxes', 'http://{name}:8080{path}'],
        ['http://recipe-helper/Family/Taxes', 'http://{name}{path}'],
        ['http://pat:8080/Family/Taxes', 'http://{user}:8080{path}'],
        ['https://studio-laptop.example.org:8443/Family/Taxes', 'https://{host}.example.org:8443{path}'],
        ['https://studio-laptop.example.org/Family/Taxes', 'https://{host}.example.org{path}'],
        ['http://spark-box:3000/Family/Taxes?x=1', 'http://{host}:3000{path}'],
        ['http://mybox:8080/Family', 'http://{host}:8080/Family'],
        ['https://mybox:8443/v1/x/y', 'https://{host}:8443/v1/x/y'],
      ]);
    });
  });
  describe('m9, m10: a cut-off key goes to its last line, and no further', () => {
    const D = '-'.repeat(5);
    const begin = (label: string) => `${D}BEGIN ${label}${D}`, end = (label: string) => `${D}END ${label}${D}`;
    // Made-up pieces, built here so nothing in the tree is shaped like a key.
    const B = 'QUJD'.repeat(16), P = 'aB3+cD4/'.repeat(8), short = 'abc' + 'DEF' + '1234' + 'ghi';
    const J = 'Nov 05 x app[1]: ';
    it('m9: every line of it, whatever it was written in', () => {
      table([
        [`${J}${begin('PRIVATE KEY')}\n${J}${P}\n${J}${short}\n`, `${J}{key}\n`],
        [`${J}${begin('PRIVATE KEY')}\n${J}aB3+cD4/eF5+gH6/iJ7+\n${J}kL8/mN9+oP0/qR1+sT2/\n${J}uV3+wX4/yZ5+aB6/cD7+\n${J}Retrying now\n`, `${J}{key}\n${J}Retrying now\n`],
        [`Nov 05 12:00:01 x app[1]: ${begin('PRIVATE KEY')}\nNov 05 12:00:02 x app[1]: ${short}\nNov 05 12:00:03 x app[1]: Done\n`, `Nov 05 12:00:01 x app[1]: {key}\nNov 05 12:00:03 x app[1]: Done\n`],
        [`> ${begin('PRIVATE KEY')}\n> ${P}\n> ${short}\n> quoted words\n`, `> {key}\n> quoted words\n`],
        [`  ${begin('PRIVATE KEY')}\n  ${P}\n  ${short}\n`, `  {key}\n`],
        [`${D.slice(2)}BEGIN RSA PRIVATE KEY${D}\n${P}\n${short}\n`, `{key}\n`],
        [`${begin('PRIVATE KEY')}\n${B}\nabc${'DEF'}1234 [truncated]\nmore`, `{key}\nmore`],
        [`${begin('PRIVATE KEY')}\n${B}\nabc-_${'DEF'}1234\nmore`, `{key}\nmore`],
        [`${begin('PRIVATE KEY')}\n${B}\nabc\nRetrying`, `{key}\nRetrying`],
        [`"${begin('PRIVATE KEY')}\\n" +\n"${P}\\n" +\n"${short}\\n"`, `"{key}\\n"`],
        [`{"k":"${begin('PRIVATE KEY')}\\n${B}\\n${short}\\n","next":"value"}`, `{"k":"{key}\\n","next":"value"}`],
        [`key: |\n  ${begin('PRIVATE KEY')}\n  aB3cD4eF5gH6\n  iJ7kL8mN9oP0\n  rest of the yaml: value\n`, `key: |\n  {key}\n  rest of the yaml: value\n`],
        [`${begin('RSA PRIVATE KEY')}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,ABC\n\n${B}\nabc\nnext words`, `{key}\nnext words`],
        [`${begin('X')}\nComment: "rsa-key"\n${B}\nnext words`, `{key}\nnext words`],
      ], {});
    });
    it('m10: normal text after a first line stays, and another kind of last line is no end of it', () => {
      table([
        [`${begin('RSA PRIVATE KEY')}\nError: load failed: x\nStatus: 500\nHint: run ssh-keygen\n\nDone\nnext line of words`, `{key}\nError: load failed: x\nStatus: 500\nHint: run ssh-keygen\n\nDone\nnext line of words`],
        [`${begin('OPENSSH PRIVATE KEY')}\n${B}\nabc\nRetrying\n\nDone\n/usr/bin/docker\n200\nnext line of words`, `{key}\nRetrying\n\nDone\n/usr/bin/docker\n200\nnext line of words`],
        [`Load key: expected ${begin('CERTIFICATE')}\nFailed\n\nStopped\nnext line of words`, `Load key: expected {key}\nFailed\n\nStopped\nnext line of words`],
        [`${begin('CERTIFICATE')}\nfree text in the middle\n/srv/a/b\n${end('PRIVATE KEY')}\nnext`, `{key}\nfree text in the middle\n{path}\n${end('PRIVATE KEY')}\nnext`],
        [`${begin('A')}\n${B}\n${end('A')}\nmiddle\n${begin('B')}\n${B}\nabc\nnext words here`, `{key}\nmiddle\n{key}\nnext words here`],
        [`${begin('A')}\n${B}\n${begin('B')}\n${B}\n${end('B')}\nkept`, `{key}\n{key}\nkept`],
      ], {});
      stays([`The file has no ${D}BEGIN line here and later has no ${D}END line, sorry.`, `not a key\n${end('RSA PRIVATE KEY')}\nabc`], {});
    });
  });
  describe('m3, m4, m6, m7: other ways a path or a machine is written', () => {
    it('m3: Windows', () => {
      table([
        ['$HOME\\Documents\\Taxes\\Jane.pdf', '$HOME\\{path}'],
        ['~\\Documents\\Taxes\\Jane.pdf', '~\\{path}'],
        ['$env:USERPROFILE\\Documents\\Taxes\\Jane.pdf', '$env:USERPROFILE\\{path}'],
        ['\\users\\Sam Doe\\x.pdf', '{path}'],
        ['\\Device\\HarddiskVolume3\\Users\\Sam Doe\\x.pdf', '{path}'],
        ['C%3A%5CUsers%5CSam%20Doe%5Cx.pdf', '{path}'],
        ['\\\\NAS-SMITH', '{path}'],
      ]);
      stays(['\\n and \\t and "\\nfoo\\nbar"', 'a \\\\nas b', '$FOO\\nbar']);
    });
    it('m4: a systemd unit made from a path', () => {
      table([
        ['home-samdoe-Smith\\x20Family.mount: Failed', '{path}.mount: Failed'],
        ['mnt-Smith\\x20Family.mount', '{path}.mount'],
        ['mnt-Smith.mount', '{path}.mount'],
        ['dev-disk-by\\x2dlabel-SMITH.device', '{path}.device'],
        ['backup-Smith\\x20Family.service', '{path}.service'],
      ]);
      stays(['docker.service', 'var-lib-docker-overlay2-abc-merged.mount', 'hatchabot.service failed', 'multi-user.target']);
    });
    it("m6: ssh's own lines", () => {
      table([
        ["Warning: the ECDSA host key for 'nobox2' differs from the key for the IP address '10.0.0.5'", "Warning: the ECDSA host key for '{host}' differs from the key for the IP address '{private-ip}'"],
        ['debug1: Connecting to nobox2 [10.0.0.5] port 22.', 'debug1: Connecting to {host} [{private-ip}] port 22.'],
        ["debug1: Authenticating to nobox2:22 as 'samuel'", "debug1: Authenticating to {host}:22 as '{user}'"],
      ]);
      stays(['Connecting to the database failed']);
    });
    it('m7: stuck to an option, a bucket, an editor link', () => {
      table([
        ['docker run -v$PWD/Family/x:/y img', 'docker run -v$PWD/{path}:/y img'],
        ['docker run -v~/Smith/x:/y img', 'docker run -v~/{path}:/y img'],
        ['"-v$HOME/Smith/x:/y"', '"-v$HOME/{path}:/y"'],
        ['s3://smith-family-backups/taxes/2025.pdf', 's3://{path}'],
        ['vscode://file/home/samuel/Jane Doe/taxes.pdf', 'vscode://file{path}'],
        ['/usr/lib/.%2e/srv/Smith', '{path}'],
      ]);
    });
    it('second pass', () => {
      for (const a of ['$HOME\\Documents\\x', '~\\Documents\\x', '$env:USERPROFILE\\x\\y', '\\\\NAS-SMITH', 'home-samdoe-Smith\\x20Family.mount', 'docker run -v$PWD/Family/x:/y img', 'vscode://file/home/samuel/Jane Doe/taxes.pdf', "debug1: Authenticating to nobox2:22 as 'samuel'"]) {
        const once = redactForPublic(a, c);
        expect(redactForPublic(once, c), a).toBe(once);
      }
    });
  });
  describe('M1, m8: a later word with a / or a file ending outweighs any stop', () => {
    it('a personal folder and file name are masked whole', () => {
      table([
        ['/home/samdoe/Insurance Denied Claims/Jane Roe 2025.pdf', '~/{path}'],
        ['/srv/Letters to Jane Roe/a.pdf', '{path}'],
        ['/srv/Letters from Jane Roe/a.pdf', '{path}'],
        ['/home/samdoe/Trip to Paris/IMG_0001.jpg', '~/{path}'],
        ['/home/samdoe/Notes for Jane Roe/x.txt', '~/{path}'],
        ['/home/samdoe/School Info Packets/Jane Roe.pdf', '~/{path}'],
        ['/home/samdoe/Legal Notice Drafts/Jane Roe.pdf', '~/{path}'],
        ['/mnt/Medical/Roe Critical Care/x.pdf', '{path}'],
        ['/home/samdoe/team status reports/jane roe.pdf', '~/{path}'],
        ['/srv/a b c d e f/g.txt', '{path}'],
        ['/srv/taxes for the kids/jane roe.pdf', '{path}'],
        // The look-ahead: eleven words, and the one that holds the /.
        [`/srv/a ${'w '.repeat(11)}b/c.pdf`, '{path}'],
        [`/srv/a/d ${'w '.repeat(12)}b/c.pdf`, `{path} ${'w '.repeat(12)}b/c.pdf`],
      ]);
    });
    it('other words that used to end a path: a stop, a colon, an @ and an =', () => {
      table([
        ['/home/samdoe/Jane Q. Public/taxes.pdf', '~/{path}'],
        ['/srv/J. Roe/taxes.pdf', '{path}'],
        ['/srv/Project: Roe Family/x.pdf', '{path}'],
        ['/home/samdoe/Smith @ Home/x.pdf', '~/{path}'],
        ['/home/samdoe/A B=C/x.pdf', '~/{path}'],
        ['~/.ssh/pat at work.pem', '~/{path}'],
        ['open /srv/Smith Family/taxes.pdf failed', 'open {path} failed'],
        ["/srv/Rock 'n Roll/x.pdf", '{path}'], ['/srv/Cost $5/x.pdf', '{path}'], ['/srv/Foo {2025}/x.pdf', '{path}'], ['/srv/Smith -Jones/x.pdf', '{path}'], ['/srv/Smith@Home Stuff/x.pdf', '{path}'],
      ]);
    });
    it('with nothing later like a path or file, the sentence after a path stays', () => {
      table([
        ['/srv/app/x.log ERROR Something Went Wrong In Module Loader Please Check Logs', '{path} ERROR Something Went Wrong In Module Loader Please Check Logs'],
        ['Failed to read /srv/app/config.json Status: 500', 'Failed to read {path} Status: 500'],
        ['/srv/data: Input/output error', '{path}: Input/output error'],
        ['GET /srv/a/b HTTP/1.1', 'GET {path} HTTP/1.1'],
        ['/srv/a/b: no such file', '{path}: no such file'],
        ['the end of /srv/a/bb. Next sentence', 'the end of {path}. Next sentence'],
      ]);
    });
    it('another path, an option or a setting ends the look-ahead', () => {
      table([
        ['/srv/a/b failed /srv/c/d', '{path} failed {path}'],
        ['/srv/a/b --out c/d', '{path} --out c/d'],
        ['/srv/a/b HOME=/srv/c/d', '{path} HOME={path}'],
        ['/srv/a/b ; x/y', '{path} ; x/y'],
        ['/srv/a/b ssh pat@mybox:/x/y', '{path} ssh {user}@{host}:{path}'],
      ]);
    });
    it('a kept library folder with a space in the name; a program and a file stay with their sentence', () => {
      table([['/usr/lib/foo Jane Roe/x.pdf', '/usr/lib/{path}'], ['/opt/homebrew/Cellar/Jane Roe/x', '/opt/homebrew/Cellar/{path}']]);
      stays(['/usr/lib/x.js failed in y/z', '/usr/bin/docker pull ghcr.io/hatchabot/x', '/usr/lib/x/libc.so.6 failed in y/z']);
    });
    it('a port and a folder in a path stay in it', () => {
      table([['/srv/Smith:5000/Family/Taxes/Jane.pdf', '{path}'], ['/etc/docker/certs.d/registry.smith.example:5000/ca.crt', '/etc/docker/certs.d/{path}']]);
    });
  });
});

describe('endpointIdentity (HB-0405)', () => {
  it("reads a runner's user and host, and never throws", () => {
    const fqdn = ['studio-laptop', 'example', 'org'].join('.');
    expect(endpointIdentity(`ssh://someone@${fqdn}:22`)).toEqual({ user: 'someone', hosts: [fqdn, 'studio-laptop'] });
    expect(endpointIdentity('tcp://a%ZZ@studio-laptop:2376')).toEqual({ user: 'a%ZZ', hosts: ['studio-laptop'] });
    expect(endpointIdentity('ssh://pat%20x@old-nas')).toEqual({ user: 'pat x', hosts: ['old-nas'] });
    // What the URL parser refuses or finds no host in is still read for its shape.
    expect(endpointIdentity('sam@old-nas:22')).toEqual({ user: 'sam', hosts: ['old-nas'] });
    expect(endpointIdentity('old-nas:2375')).toEqual({ hosts: ['old-nas'] });
    expect(endpointIdentity('ssh://sam@old%ZZnas')).toEqual({ user: 'sam', hosts: ['old%ZZnas'] });
    expect(endpointIdentity('ssh://sam@10.0.0.7')).toEqual({ user: 'sam', hosts: [] });
    expect(endpointIdentity('unix:///var/run/docker.sock')).toEqual({ hosts: [] });
    expect(endpointIdentity(undefined)).toEqual({ hosts: [] });
  });
});

const facts: ReportFacts = {
  version: 'v9.9.9', install: 'bundle linux-arm64', platform: 'linux-arm64', node: 'v22.0.0', openclaw: '2026.9.6',
  doctor: [{ level: 'ok', text: 'Docker 29' }, { level: 'fail', text: 'Backups: none', fix: 'run scripts/backup-volumes.sh' }],
  failures: [{ at: '2026-10-06T10:00:00Z', event: 'provision.failed', agent: 'Recipe Box', detail: '{"error":"disk full in /home/pat"}' }],
  agent: { name: 'Recipe Box', state: 'FAILED', reason: 'disk full', model: 'claude-sonnet-5', logs: 'line 1\nline 2' },
};

describe('buildReport', () => {
  it('starts with the marker, carries the facts, masked, and leaves agent names out', () => {
    const r = buildReport({ title: 'Rebuild fails at kitchen-box', whatHappened: 'It failed.', steps: '1. Rebuild', diagnosis: 'The disk check is wrong (src/x.ts:12).', confidence: 'medium', suggestedPatch: '--- a/src/x.ts\n+++ b/src/x.ts\n@@\n-a\n+b', by: 'agent' }, facts, ctx);
    expect(r.body.split('\n')[0]).toBe('<!-- hatchabot-report v1 version=v9.9.9 install=bundle-linux-arm64 -->');
    expect(r.title).toBe('Rebuild fails at {host}');
    for (const h of ['### What happened', '### Steps to reproduce', '### Diagnosis (by the Hatchabot agent on this machine — confidence: medium)', '### Suggested fix (against v9.9.9)', '### Environment', '### hatchabot doctor', '### Recent failures', '### Agent log']) expect(r.body).toContain(h);
    expect(r.body).toContain('```diff\n--- a/src/x.ts');
    expect(r.body).toContain('✗ Backups: none\n    → run scripts/backup-volumes.sh');
    expect(r.body).toContain('disk full in ~');
    expect(r.body).not.toContain('Recipe Box');
  });

  it("a person's report has no agent section and no diagnosis heading", () => {
    const r = buildReport({ title: 'x', whatHappened: 'y', by: 'person' }, { version: 'v1.0.0', install: 'git checkout', platform: 'darwin-arm64', node: 'v22' }, ctx);
    expect(r.body).not.toContain('### Diagnosis');
    expect(r.body).not.toContain('### Suggested fix');
    expect(r.body).toContain('Hatchabot v1.0.0 (git checkout) · darwin-arm64 · Node v22');
  });
});

describe('how long masking takes (HB-0405)', () => {
  // On the server's one thread, and PATCH bounds a body at 60,000 characters and masks it twice: it took 17 s before.
  const big = { home: '/home/pat', user: 'pat', host: 'kitchen-box', names: Array.from({ length: 500 }, (_, i) => `Garden Notes ${i}`), people: Array.from({ length: 500 }, (_, i) => `Robin Example${i}`), hosts: ['studio-laptop'], users: ['someone'], paths: ['/mnt/pantry-nas'], secrets: ['seedling-42-compost'] };
  for (const [what, unit] of [['a.', 'a.'], ['a@', 'a@'], ['/a', '/a'], ['a-', 'a-'], ['a-.', 'a-.'], ['a:', 'a:'], ['~/a ', '~/a '], ['a+', 'a+'], ['--token a ', '--token a '], ['password a1 ', 'password a1 '], ['pass=a ', 'pass=a '], ['-u a:b ', '-u a:b '], ['mysql ', 'mysql '], ['/a/b c ', '/a/b c '], ['/a b/ ', '/a b/ '], ['/a/b A ', '/a/b A '], ['/a\\', '/a\\'], ['/a…', '/a…'], ['😀', '😀'], ['/😀', '/😀'], ['/tmp/a b/', '/tmp/a b/'], ['/a)', '/a)'], [')', ')'], ['+1 ', '+1 '], ['1.', '1.'], ['1-', '1-'], ['token ', 'token '], ['"/a', '"/a'], ["'", "'"], ['%40', '%40'], ['C:\\a ', 'C:\\a '], ['a', 'a'], ['aB1 ', 'aB1 '], ['aB1+', 'aB1+'], ['aB1/', 'aB1/'], ['-----BEGIN ', '-----BEGIN '], ['-----BEGIN a-----\n', '-----BEGIN a-----\n'], ['-----END a-----', '-----END a-----'], ['-----BEGIN a-----\naB1\n', '-----BEGIN a-----\naB1\n'], ['/usr/share/A ', '/usr/share/A '], ['/etc/ssl/certs/a ', '/etc/ssl/certs/a '], ['/proc/1/root/a/', '/proc/1/root/a/'], ['~/hatchabot/A ', '~/hatchabot/A '], ['/app/A/', '/app/A/'], ['%20a', '%20a'], ['%2', '%2'], ['$A/b ', '$A/b '], ['%A%\\a ', '%A%\\a '], ['-v/a/b ', '-v/a/b '], ['\\\\?\\a ', '\\\\?\\a '], ['{host}:1/a/b ', '{host}:1/a/b '], ['/a/b Word ', '/a/b Word '], ['/a/b and ', '/a/b and '], ['/a/b Word: ', '/a/b Word: '], ["O'Brien ", "O'Brien "], ['512 256 ', '512 256 ']] as const) {
    it(`60,000 characters of "${what}" take well under a second`, () => {
      const text = unit.repeat(Math.ceil(60_000 / unit.length)).slice(0, 60_000);
      // CPU time, which a busy machine does not stretch. The bug it guards against took 9 to 17 s.
      expect(cpuMs(() => redactForPublic(text, big), 3000)).toBeLessThan(3000);
    });
  }
});

describe('how long masking takes on what the third review added (HB-0405)', () => {
  const c = { home: '/home/pat', user: 'will', users: ['max', 'page'], people: ['Will Page', 'Rose Brown'] };
  for (const unit of ['-', '---BEGIN ', '---BEGIN A---\n', '---BEGIN A---\nabcDEF12\n', '---BEGIN A---\\n', 'a@', 'a@/', '/a a@a@', '{host}.a', '{host}.a/', '/a?b=', '/v1/a?b=c ', '?a=b/c&', 'home-', 'home-a.service', 'x\\x20', 'a\\x20.mount ', 'for will ', 'user will ', 'chown ', 'su -a ', '-rw-r--r-- 1 a b ', 'usermod a ', '$HOME\\', '~\\a ', '-v$A/', '%2Fa', 'a%5C', '/a/b c ', '/a/b. c ', '/a/b: c ', '/usr/lib/a b ', 'Aa1/',
    // HB-0497, HB-0499: a folder's punctuation, an escaped slash, a credential's path, a mount's options, a groups list.
    '/a*', 'a*/', '/a|b', '/a<', '*', '\\/a', '\\\\/a\\/', '\\/a b', 'token: /a b ', 'token: /a/b ', 'pass=/a b ', ',a=/b ', '/a,b=', 'groups=1(will),', '-vC:\\a ', 'hf_a', '/a.b: c ']) {
    it(`60,000 characters of ${JSON.stringify(unit)} take well under a second`, () => {
      const text = unit.repeat(Math.ceil(60_000 / unit.length)).slice(0, 60_000);
      expect(cpuMs(() => redactForPublic(text, c), 3000)).toBeLessThan(3000);
    });
  }
});

describe('how long masking takes with many names (HB-0405)', () => {
  it('2,000 names, all of them in 60,000 characters of text, take well under a second', () => {
    const names = Array.from({ length: 2000 }, (_, i) => `Word${i} Other${i}`);
    const text = names.join(' ').repeat(2).slice(0, 60_000);
    let out = '';
    expect(cpuMs(() => { out = redactForPublic(text, { names }); }, 3000)).toBeLessThan(3000);
    expect(out.startsWith('{name} {name}')).toBe(true);
  });
});

// What the last check before v2.173.0 found still going public (HB-0501), and the credential shapes of HB-0497 and HB-0499.
describe('credential shapes in JSON, hashes and key files (HB-0501, HB-0499, HB-0497)', () => {
  const table = (rows: ReadonlyArray<readonly [string, string]>) => { for (const [a, b] of rows) expect(redactForPublic(a, {}), a).toBe(b); };
  const stays = (rows: readonly string[]) => { for (const a of rows) expect(redactForPublic(a, {}), a).toBe(a); };
  it('a quote inside a quoted value does not cut it', () => {
    table([
      [String.raw`{"pass":"a\"b-made-up"}`, '{"pass":"***"}'],
      [String.raw`\"pass\":\"a\\\"b-made-up\"`, String.raw`\"pass\":\"***\"`],
      [String.raw`'pass': 'it\'s-made-up'`, `'pass': '***'`],
      [String.raw`"GARDEN_KEY":"a\"b-made-up"`, '"GARDEN_KEY":"***"'],
      [String.raw`{"x":"{\"token\":\"a\\\"b-made-up\"}"}`, String.raw`{"x":"{\"token\":\"***\"}"}`],
    ]);
  });
  it('a cut-off value, an unquoted one, and Ruby hashes', () => {
    table([
      [String.raw`\"password\":\"made-up`, String.raw`\"password\":\"***`],
      [String.raw`\"token\":123456`, String.raw`\"token\":***`],
      ['{"pass":123456}', '{"pass":***}'],
      [':password => "made-up"', ':password => "***"'],
      ['password => made-up', 'password => ***'],
    ]);
  });
  it('mixed quoting that proper escaping does not make', () => {
    table([
      [String.raw`\\"password\":\"made-up\"`, String.raw`\\"password\":\"***\"`],
      [String.raw`\"pass":"made-up"`, String.raw`\"pass":"***"`],
      [String.raw`"pass\":\"made-up\"`, String.raw`"pass\":\"***\"`],
    ]);
    stays(['{"test_pass":12}', '{"pass":true}', String.raw`\"pass\":\"ok\"`, '"monkey":"banana"', 'token => token.trim()']);
  });
  it('a number after the name, a bearer value, known prefixes, and a quoted -p (HB-0499)', () => {
    table([
      ['TOKEN2=abc', 'TOKEN2=***'], ['PASSWORD1=abc', 'PASSWORD1=***'], ['API_KEY_2=abc', 'API_KEY_2=***'], ['SECRET_KEY_BASE=abc', 'SECRET_KEY_BASE=***'],
      ['got bearer abc123def', 'got bearer ***'], ['sent Basic bWFkZTp1cA==.', 'sent Basic ***.'],
      ['glpat-made-up-12', '***'], ['hf_MadeUp1234', '***'],
      [`mysql -p'hunter 22'`, 'mysql -p***'], ['mysql -p"made up" db', 'mysql -p*** db'], ["mysql -p'made up", 'mysql -p***'], ["sshpass -p 'made up' ssh x", 'sshpass -p *** ssh x'],
    ]);
    stays(['send a bearer token in the header', 'use basic auth', 'basic v2 API', 'Bearer Token missing', 'Bearer $GARDEN_TOKEN', 'pip install hf_transfer', 'mysql is down, try docker run -p3306:3306']);
  });
  it('a PuTTY key file goes whole, with no BEGIN line (HB-0497)', () => {
    const ppk = ['PuTTY-User-Key-File-3: ssh-ed25519', 'Encryption: none', 'Comment: made-up-key', 'Public-Lines: 2', 'AAAAC3MadeUpMadeUpMadeUpMadeUpMadeUp+MadeUp/MadeUp', 'MadeUpMadeUp',
      'Private-Lines: 1', 'AAAAIMadeUpPrivateMadeUpMadeUpMadeUp+Xyz=', 'Private-MAC: 0123456789abcdef0123456789abcdef'];
    table([
      [`key:\n${ppk.join('\n')}\nDone`, 'key:\n{key}\nDone'],
      [`"${ppk.join('\\n')}"`, '"{key}"'],
      // Cut off: to the last line of base64.
      [`${ppk.slice(0, 8).join('\n')}\nError: x`, '{key}\nError: x'],
      // Pasted from the private half.
      [`${ppk.slice(6).join('\n')}\nDone`, '{key}\nDone'],
    ]);
  });
});

// What the masking still let through after the third review (HB-0497, HB-0499), and a line it lost for nothing.
describe('what the third review left: credential paths, folder punctuation, escaped and stuck paths (HB-0497, HB-0499)', () => {
  const table = (rows: ReadonlyArray<readonly [string, string]>, c: Parameters<typeof redactForPublic>[1] = {}) => { for (const [a, b] of rows) expect(redactForPublic(a, c), a).toBe(b); };
  const stays = (rows: readonly string[], c: Parameters<typeof redactForPublic>[1] = {}) => { for (const a of rows) expect(redactForPublic(a, c), a).toBe(a); };
  it('a path after a credential name goes whole, past its spaces, as a path is read (HB-0497)', () => {
    table([
      ['token: /srv/Smith Family/x.pdf', 'token: ***'],
      ['TOKEN: /srv/Smith Family/x.pdf could not be read', 'TOKEN: *** could not be read'],
      ['GARDEN_TOKEN=/srv/Smith Family/x.pdf done', 'GARDEN_TOKEN=*** done'],
      ['password = /srv/Smith Family/x.pdf', 'password = ***'],
      ['api_key: ~/Smith Family/key.txt', 'api_key: ***'],
      ['--token /srv/Smith Family/x.pdf', '--token ***'],
      ['db_pass=/srv/Smith Family/x.pdf', 'db_pass=***'],
      ['GARDEN_KEY=/srv/Smith Family/x.pdf', 'GARDEN_KEY=***'],
      ['dbPass=/srv/Smith Family/x.pdf', 'dbPass=***'],
      ['token: C:\\Users\\Smith Family\\x.pdf', 'token: ***'],
      ['password=/srv/Smith Family', 'password=***'],
      // Unchanged: a value with no space, a one-name value, and the shell's folders.
      ['token: /srv/x/y', 'token: ***'], ['password=/hunter2', 'password=***'],
      ['PWD=/srv/Smith Family/x ; USER=root', 'PWD={path} ; USER=root'], ['OLDPWD=/srv/Smith Family/x', 'OLDPWD={path}'],
    ]);
  });
  it("a * in a folder's name: the path goes on while more of it follows in the same word (HB-0497)", () => {
    table([
      ['open /srv/Smith*Family/x.pdf failed', 'open {path} failed'],
      ['open /srv/*Smith/x.pdf failed', 'open {path} failed'],
      ['ls /srv/logs/*.log', 'ls {path}'],
      ['open /srv/Smith Family*Jones/x.pdf failed', 'open {path} failed'],
      ['C:\\Users\\Smith*Jones\\x.pdf', '{path}'],
    ]);
    // Not a regex's .* \s* ]*, a comment's end, or a bold mark. A glob with no more path after it goes with the path,
    // and is shown after its mask (HB-2004).
    stays(['/compaction-diag\\] start .*trigger=manual/', String.raw`/Cache reads\s*851M\s*85%/`, '/** POST /v1/apps/inspect */', '**/v1/hosts**', 'ls /usr/lib/*.so']);
    table([['rm -rf /srv/x/*', 'rm -rf {path}*']]);
  });
  it('a | ; < > ends a path, as the guide says: a pipe, a separator, a redirect, a tag or a regex far more often (HB-0497)', () => {
    table([
      ['open /srv/Smith|Jones/x.pdf failed', 'open {path}|Jones/x.pdf failed'], ['open /srv/Smith;Jones/x.pdf failed', 'open {path};Jones/x.pdf failed'],
      ['open /srv/Smith<Jones/x.pdf failed', 'open {path}<Jones/x.pdf failed'], ['cat /srv/a/b|grep x', 'cat {path}|grep x'], ['cd /srv/a/b;ls -l', 'cd {path};ls -l'],
      ['<td>/srv/a/b</td>', '<td>{path}</td>'], ['cat /srv/a/b 2>/dev/null', 'cat {path} 2>/dev/null'],
    ]);
    stays(['PATH=/usr/local/bin;/usr/bin', 'cat /tmp/a.log|/usr/bin/sort', "if (!/offline maintenance|could not be read/.test(out)) break;", '<key>RunAtLoad</key><true/>']);
  });
  it("Hugging Face's tokens under 40 characters in any case; a package or a function stays (HB-0499)", () => {
    const hf = ['h', 'f_'].join('');
    const lower = 'qwertyuiop'.repeat(3) + 'asdf';
    table([[`${hf}${lower}`, '***'], [`login with ${hf}${lower.slice(0, 20)}`, 'login with ***'], [`${hf}MadeUp12`, '***']]);
    stays([`pip install ${hf}transfer`, `${hf}hub_download failed`, `from huggingface_hub import ${hf}hub_url`, `${hf}xet`]);
  });
  it('a path in a --mount option, escaped in JSON, stuck to -v as a drive, or after ~%2F in a query (HB-0499)', () => {
    table([
      ['docker run --mount "type=bind,source=/srv/Quincy Family/x,target=/data" img', 'docker run --mount "type=bind,source={path},target=/data" img'],
      ['--mount type=bind,source=/srv/Quincy Family,target=/data', '--mount type=bind,source={path},target=/data'],
      ['--mount type=bind,src=/srv/Quincy/x,dst=/data,readonly', '--mount type=bind,src={path},dst=/data,readonly'],
      [String.raw`{"path":"\/srv\/Quincy\/x.pdf"}`, '{"path":"{path}"}'],
      [String.raw`{"msg":"open \/srv\/Quincy Family\/x.pdf failed"}`, '{"msg":"open {path} failed"}'],
      [String.raw`{\"path\":\"\\\/srv\\\/Quincy\\\/x.pdf\"}`, String.raw`{\"path\":\"{path}\"}`],
      [JSON.stringify({ path: String.raw`\/srv\/Quincy\/x.pdf` }).slice(1, -1), String.raw`"path":"{path}"`],
      [String.raw`{"path":"\/usr\/share\/Quincy\/x.pdf"}`, String.raw`{"path":"\/usr\/share\/{path}"}`],
      [String.raw`{"path":"\/.config\/smith\/x"}`, '{"path":"{path}"}'],
      ['docker run -vD:\\Quincy Family:/data img', 'docker run -v{path}:/data img'],
      ['GET /v1/files?path=~%2FQuincy 500', 'GET /v1/files?path={path} 500'],
      ['GET /v1/files?path=$HOME%2FQuincy 500', 'GET /v1/files?path={path} 500'],
    ]);
    // A regex's escaped slashes are code: after ^ ( : = ' or a slash they start no path.
    stays([String.raw`{"bin":"\/usr\/bin\/docker","route":"\/v1\/hosts"}`, String.raw`const re = /^\/v1\/hosts\/[a-z]+$/;`, String.raw`a \/ b`,
      String.raw`x = s.replace(/\/+$/, '')`, String.raw`const re = /^\/home\/[^/]+\/hatchabot/;`, String.raw`/(?<=\/agents\/)[a-z0-9_-]+(?=\/)/g`, String.raw`/-vol:\/home\/node:ro /`, String.raw`/a|cp '\/seed\/|b/`,
      String.raw`/^rm -f "\/home\/node\/AGENTS\.md\.tmp-[0-9a-f]+"$/`, String.raw`/rm -r \/srv\/backups\/2026-10-01$/`, String.raw`/notes -> \/srv\/shared\/notes/.test(x)`]);
  });
  it("a common-word username in id's groups list (HB-0499)", () => {
    table([
      ['uid=1000(will) gid=1000(will) groups=1000(will),27(sudo),999(docker)', 'uid=1000({user}) gid=1000({user}) groups=1000({user}),27(sudo),999(docker)'],
      ['groups=27(sudo),1000(will)', 'groups=27(sudo),1000({user})'],
    ], { users: ['will'] });
    stays(['groups=1000(staff),27(sudo)', 'it will fail'], { users: ['will'] });
  });
  it("a file's path and a colon end the path: the message after it stays, even with a file named in it (HB-0499)", () => {
    table([
      ['/srv/data/x.conf: permission denied while saving backup.tar', '{path}: permission denied while saving backup.tar'],
      ['open /srv/Smith/x.conf: denied, see /srv/y.log', 'open {path}: denied, see {path}'],
      // A folder's name can still hold a colon, and one ending like a file a space.
      ['/srv/Project: Roe Family/x.pdf', '{path}'], ['/srv/Mr.and Mrs Smith/x.pdf', '{path}'],
    ]);
    stays(['/app/src/x.ts: failed reading config.json', '/tmp/x.log: could not write out.txt']);
  });
});

// The review of that fix (S68): what it let through that main masked, and what it left of HB-0497 and HB-0499.
describe('the review of the third-review fix: nothing main masked goes out, and the rest of HB-0497 and HB-0499', () => {
  const table = (rows: ReadonlyArray<readonly [string, string]>, c: Parameters<typeof redactForPublic>[1] = {}) => { for (const [a, b] of rows) expect(redactForPublic(a, c), a).toBe(b); };
  const stays = (rows: readonly string[], c: Parameters<typeof redactForPublic>[1] = {}) => { for (const a of rows) expect(redactForPublic(a, c), a).toBe(a); };
  it('a , and a name and = are more of an ordinary path; only a mount list ends a field there, its source read whole', () => {
    table([
      ['backup /srv/archive,owner=Fernsby/records.pdf done', 'backup {path} done'],
      ['C:\\Backups\\archive,owner=Fernsby\\records.pdf', '{path}'],
      ['docker run --mount "type=bind,source=/srv/household fernsby,target=/data" img', 'docker run --mount "type=bind,source={path},target=/data" img'],
      ["docker run --mount 'type=bind,src=/srv/Fernsby Family/x,readonly' img", "docker run --mount 'type=bind,src={path},readonly' img"],
      ['docker run --mount=type=bind,source=/srv/Fernsby Family/x,target=/data img', 'docker run --mount=type=bind,source={path},target=/data img'],
    ]);
    stays(['docker run --mount type=volume,src=garden,dst=/data img', 'docker run --mount "type=bind,source=/var/run/docker.sock" img']);
  });
  it('a file name, a colon and a message end the path only when the message reads as one: a capital or a separator goes on as before', () => {
    table([
      ['/srv/Archive.zip: Fernsby/records.pdf', '{path}'], ['/srv/Archive.zip: fernsby family/records.pdf', '{path}'],
      ['/srv/data/x.conf: permission denied while saving Fernsby.tar', '{path}'], ['/app/src/x.ts: failed reading Config.json', '{path}'],
      ['/srv/data/x.conf: permission denied while saving backup.tar', '{path}: permission denied while saving backup.tar'],
    ]);
  });
  it('a credential\'s path and a log\'s message after it: the message stays, as it did, word for word', () => {
    table([
      ['token: /srv/config/key.pem failed while saving backup.tar', 'token: *** failed while saving backup.tar'],
      ['token: /srv/data/x.conf: permission denied while saving backup.tar', 'token: *** permission denied while saving backup.tar'],
      ['token: /srv/Fernsby Family/key.pem failed while saving backup.tar', 'token: *** failed while saving backup.tar'],
    ]);
  });
  it('a query value that is a written home path is read past its spaces; an encoded one is judged decoded, twice at most', () => {
    table([
      // As main read them: the path goes on to the line's next space or option, the next parameter with it.
      ['GET /v1/files?path=~\\Fernsby Family\\notes.pdf&x=1', 'GET /v1/files?path=~\\{path}'],
      ['GET /v1/files?path=~/Fernsby Family/notes.pdf&x=1', 'GET /v1/files?path=~/{path}'],
      ['GET /f?path=~%252FFernsby&x=1', 'GET /f?path={path}&x=1'], ['GET /f?path=%252Fsrv%252FFernsby&x=1', 'GET /f?path={path}&x=1'],
      ['GET /f?to=ottoline%2540example.org&x=1', 'GET /f?to={email}&x=1'],
    ]);
    stays(['GET /f?limit=${Math.trunc(n)}&x=1', 'GET /f?q=~tilde&x=1']);
  });
  it('a credential\'s path on the next line or in brackets goes whole, the brackets kept', () => {
    table([
      ['token:\n    /srv/Fernsby Family/key.pem', 'token:\n    ***'],
      ['token: [/srv/Fernsby Family/key.pem]', 'token: [***]'], ['password = (/srv/Fernsby Family/key.pem)', 'password = (***)'],
      ['token: [/srv/Fernsby Family/key.pem] and more', 'token: [***] and more'],
    ]);
  });
  it('a report masked before the fix: what its mask left of a credential\'s path goes, a message after one stays', () => {
    table([['token: *** Family/x.pdf', 'token: ***'], ['password: *** Fernsby Family/taxes/x.pdf now', 'password: *** now']]);
    stays(['token: *** failed while saving backup.tar', 'token: ***', 'see `token: ***` here']);
  });
  it('a path in a JSON string is judged as the string reads: after = ( [, mixed slashes, \\u escapes, one level down', () => {
    table([
      [String.raw`{"msg":"path=\/srv\/Fernsby\/x.pdf"}`, '{"msg":"path={path}"}'],
      [String.raw`{"msg":"open(\/srv\/Fernsby\/x.pdf) failed"}`, '{"msg":"open({path}) failed"}'],
      [String.raw`{"msg":"cp [\/srv\/Fernsby\/x.pdf]"}`, '{"msg":"cp [{path}]"}'],
      [String.raw`{"p":"\/srv/Fernsby\/x.pdf"}`, '{"p":"{path}"}'],
      [String.raw`{"p":"\u002fsrv\u002fFernsby\u002fx.pdf"}`, '{"p":"{path}"}'],
      [String.raw`{"msg":"open \/srv\/Fernsby Family\/x.pdf: permission denied"}`, '{"msg":"open {path}: permission denied"}'],
      [String.raw`"{\"msg\":\"open \\\/srv\\\/Fernsby Family\\\/x.pdf: permission denied\"}"`, String.raw`"{\"msg\":\"open {path}: permission denied\"}"`],
      [String.raw`"{\"msg\":\"path=\\\/srv\\\/Fernsby\\\/x.pdf\"}"`, String.raw`"{\"msg\":\"path={path}\"}"`],
      [String.raw`{"msg":"saved\n/srv/Fernsby/x.pdf"}`, String.raw`{"msg":"saved\n{path}"}`],
    ]);
    // A kept path stays as it was written, a script's \n too; a regex's escapes are not JSON's, nor a shell's string.
    stays([String.raw`{"bin":"\/usr\/bin\/docker","route":"\/v1\/hosts"}`, String.raw`/^rm -f "\/home\/node\/AGENTS\.md\.tmp-[0-9a-f]+"$/`,
      String.raw`{"script":"#!/bin/sh\ntrap '' TERM\nexec /bin/sleep 30\n"}`, String.raw`if [ "$(awk '$1 !~ /^\/dev\/zram/' "$f")" ]; then`]);
  });
  it('a * after a combining mark, an astral letter or a shell\'s backslash still joins the path', () => {
    table([
      ['open /srv/Cafe\u0301*Fernsby/x.pdf failed', 'open {path} failed'],
      ['open /srv/\u{1D4D5}ernsby*Family/x.pdf failed', 'open {path} failed'],
      ['open /srv/Fernsby\\*Family/x.pdf failed', 'open {path} failed'],
    ]);
    stays([String.raw`/Cache reads\s*851M/`]);
  });
  it("each entry of id's groups on its own, for every configured user, in any case", () => {
    const c = { users: ['will', 'mark'] };
    table([
      ['groups=12345,1000(will),27(sudo)', 'groups=12345,1000({user}),27(sudo)'],
      ['groups=1002(domain users),1001(mark)', 'groups=1002(domain users),1001({user})'],
      ['groups=1000(Will),1001(MARK)', 'groups=1000({user}),1001({user})'],
    ], c);
    stays(['groups=27(sudo),1002(domain users)'], c);
  });
  it('a value of three stars and more is a value: only a closing backtick of inline code is the text\'s', () => {
    table([['PASSWORD=***!?', 'PASSWORD=***'], ['see `token: plum22` here', 'see `token: ***` here'], ['see `token: /srv/Fernsby Family/x.pdf` here', 'see `token: ***` here']]);
  });
});

// Each read is bounded by its own token or field (S68 review): four times the text costs about four times the CPU.
describe('how long masking takes on what the review of the third-review fix found quadratic', () => {
  const c = { home: '/home/pat', user: 'will', users: ['max', 'page'], people: ['Will Page', 'Rose Brown'] };
  const make = (unit: string) => (n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  const families: Record<string, (n: number) => string> = {
    'credential paths in a query': make('token=/a/b&'), 'mixed credential paths in a query': make('pass=/c/d&token=/a/b&'),
    'globs a ; separates': make('/a/*.b;'), 'globs a : separates': make('/a/*.b:'),
    'a quoted path in a string ending in backslashes': (n) => `\\"/a${'\\'.repeat(n)}x"`,
    'escaped JSON strings': make('"\\/a\\/b" '), 'mount lists': make('--mount "source=/a b,'), 'old masks': make('token: *** a/b '),
    'credentials in brackets': make('token: [/a b '), 'groups': (n) => `groups=${make('1(a b),')(n)}`,
    // Credential names chained in one value (the release review of wave 5): each name begins inside the value before it.
    'pw= chains': make('pw='), 'pw= chains then a space': (n) => `${make('pw=')(n)} x`, 'token= chains then a space': (n) => `${make('token=')(n)} /a b`,
    'token: chains then a space': (n) => `${make('token:')(n)} x`, 'KEY= chains then a space': (n) => `${make('KEY=')(n)} x.pdf`,
    'pw= chains of paths then a space': (n) => `${make('pw=/a/')(n)} b c`,
  };
  for (const [name, text] of Object.entries(families)) {
    it(`${name}: 60,000 characters cost at most about four times 15,000`, () => {
      const small = cpuMs(() => redactForPublic(text(15_000), c)), big = cpuMs(() => redactForPublic(text(60_000), c));
      expect(big).toBeLessThan(8 * Math.max(small, 2) + 20);
    });
  }
});

// The review of the first fix (HB-0501): two of its changes let a credential through, and some masks went too far.
describe('the review of the HB-0501 fix: a leak is worse than a lost word', () => {
  const table = (rows: ReadonlyArray<readonly [string, string]>) => { for (const [a, b] of rows) expect(redactForPublic(a, {}), a).toBe(b); };
  const stays = (rows: readonly string[]) => { for (const a of rows) expect(redactForPublic(a, {}), a).toBe(a); };
  it('a pass or key value ending in a backslash does not take the next field with it', () => {
    let text = JSON.stringify({ db_pass: 'Made-up\\', GARDEN_KEY: 'made-up-2', other_pass: 'made-up-3' });
    for (let level = 0; level < 3; level++) {
      const out = redactForPublic(`log: ${text}`, {});
      for (const v of ['Made-up', 'made-up-2', 'made-up-3']) expect(out, `level ${level}: ${text}`).not.toContain(v);
      text = JSON.stringify(text);
    }
    table([[String.raw`{'pass': 'a\\', 'other_pass': 'Made-up9'}`, `{'pass': '***', 'other_pass': '***'}`]]);
  });
  it('a password stuck to -p is the whole shell word', () => {
    table([[String.raw`mysql -u root -p'it'\''s-Made9' mydb`, 'mysql -u root -p*** mydb'], ["mysqldump -u root -p'ab'cd123 db", 'mysqldump -u root -p*** db'], ['mysql -p"$X"Made9 db', 'mysql -p*** db'],
      [String.raw`sshpass -p 'it'\''s-Made9' ssh x`, 'sshpass -p *** ssh x'], ["sshpass -p'ab'Made9 ssh x", 'sshpass -p*** ssh x']]);
  });
  it('camelCase and mixed-case pass and key names', () => {
    table([['{"dbPass":"made-up"}', '{"dbPass":"***"}'], ['{"mqttPass":"made9"}', '{"mqttPass":"***"}'], ['{"sshKey":"made-up"}', '{"sshKey":"***"}'], ['{"authKey":"made9"}', '{"authKey":"***"}'],
      ['{"appKey":"made9"}', '{"appKey":"***"}'], ['dbPass=made9', 'dbPass=***'], ['"Garden_Key":"abc1"', '"Garden_Key":"***"'], ['"garden_KEY":"abc1"', '"garden_KEY":"***"'], ['Garden_Key=abc', 'Garden_Key=***']]);
    stays(['bypass=on', 'compass=north', 'monkey=x', 'sortKey: name', 'testPass=12', "const p = ok ? 'dbPass' : cfg.pass;", "typeof rt === 'string' ? 'session-key' : rt?.source;"]);
  });
  it('bearer and basic: a token, not a word', () => {
    table([['basic YWJjZGVm here', 'basic *** here'], ['bearer Made.Up9.Token', 'bearer ***'], ['got bearer abc123def', 'got bearer ***']]);
    stays(['a basic step-by-step guide', 'basic read-only access', 'Use basic v2.173.1 or later', '<i>Basic Information</i>', 'bearer (ownerForCliToken rejects it)', "'Bearer hatchabot_'"]);
  });
  describe('a PuTTY key file with a prefix on every line', () => {
    const line = (n: number) => `AAAA${`MadeUp${n}+Key/`.repeat(8)}`.slice(0, 64);
    const ppk = ['PuTTY-User-Key-File-2: ssh-rsa', 'Encryption: none', 'Comment: made-up-key', 'Public-Lines: 2', line(1), line(2), 'Private-Lines: 3', line(3), line(4), 'TailMadeUp5=', 'Private-MAC: 0123456789abcdef'];
    const forms: Array<[string, (l: string, i: number) => string]> = [
      ['an indent', (l) => `    ${l}`], ["a quote's >", (l) => `> ${l}`], ['spaces at the end', (l) => `${l}  `],
      ["a journal's prefix, its time changing", (l, i) => `Nov 06 10:00:${String(i).padStart(2, '0')} box app[12]: ${l}`], ["cat -n's numbers", (l, i) => `${String(i + 1).padStart(6)}\t${l}`],
    ];
    for (const [what, wrap] of forms) {
      it(what, () => {
        const out = redactForPublic(`${ppk.map(wrap).join('\n')}\nDone`, {});
        expect(out).toContain('{key}');
        expect(out).not.toContain('MadeUp');
        expect(out.endsWith('Done')).toBe(true);
      });
    }
    it('a cut-off key keeps the word after it; a header named in a sentence, or headers with no key, stay', () => {
      table([[`Key contents:\nPrivate-Lines: 1\n${line(1)}\nok\nnext`, 'Key contents:\n{key}\nok\nnext']]);
      stays(['the header Private-Lines: says how many lines follow, then the MAC', 'PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nok']);
    });
  });
});

// The second review of the HB-0501 fix: what still went through, or newly did.
describe('the second review of the HB-0501 fix', () => {
  const table = (rows: ReadonlyArray<readonly [string, string]>) => { for (const [a, b] of rows) expect(redactForPublic(a, {}), a).toBe(b); };
  const stays = (rows: readonly string[]) => { for (const a of rows) expect(redactForPublic(a, {}), a).toBe(a); };
  it('masks whole credential values at public report boundaries (HB-0507)', () => {
    table([
      ["curl -u 'made:up value' next", "curl -u '***:***' next"],
      ['curl --user="made:up value" next', 'curl --user="***:***" next'],
      ['"auth":"made-up identity"', '"auth":"***"'],
      ['pass=${user}madeup', 'pass=***'],
      ['"credentials": made:up', '"credentials": ***'],
      ['password: ”made up”', 'password: ”***”'],
      ["env('GARDEN_KEY', 'made up')", "env('GARDEN_KEY', '***')"],
      ['basic A2c', 'basic ***'], ['Bearer b2', 'Bearer ***'],
      ['Bearer garden_seed', 'Bearer ***'],
      ['PuTTY-User-Key-File-3: test\nComment: garden\\notes\nPublic-Lines: 1\nAAAA\nPrivate-Lines: 1\nBBBB\nPrivate-MAC: 01\nDone', '{key}\nDone'],
    ]);
    expect(redactForPublic("'password' => env('GARDEN', 'hidden fallback')", {})).not.toContain('hidden fallback');
    expect(redactForPublic('password=${user}madeup', {})).toBe('password=***');
    stays(['password => abc(123)', 'token => my.secret', 'pass=${user}', "env('GARDEN')"]);
  });
  it('masks one curl user argument and preserves the next command', () => {
    // Built here: written out beside a curl it reads as a credential to gitleaks (.gitleaks.toml).
    const nodeUser = ['node', 'node'].join(':');
    table([
      ["curl --user   'made:up value';echo done", "curl --user   '***:***';echo done"],
      ['curl -u\t":made up"&&echo done', 'curl -u\t"***:***"&&echo done'],
      ["curl -umade:'up value'|sort", "curl -u***:***|sort"],
      [`docker run -u ${nodeUser} x;curl -u ${nodeUser}`, `docker run -u ${nodeUser} x;curl -u ***:***`],
      ["Here's my command: curl -u 'made:up value';echo done", "Here's my command: curl -u '***:***';echo done"],
      ["curl docker --user 1000:1000", "curl docker --user ***:***"],
      ["curl --user \\\n  'made:up value';echo done", "curl --user \\\n  '***:***';echo done"],
      ["curl -u 'made:up\nvalue';echo done", "curl -u '***:***';echo done"],
      ["curl --user\n ':made up';echo ready", "curl --user\n '***:***';echo ready"],
      [String.raw`curl -u made:up\ value\;ok;echo done`, "curl -u ***:***;echo done"],
    ]);
  });
  it('preserves auth modes, logging defaults and prose outside credential context', () => {
    stays(['"auth":"disabled"', "env('LOG_CHANNEL', 'stderr')", 'Bearer read-only access']);
    const config = '{"auths":{"registry":{"auth":"disabled"}},"other":{"auth":"disabled"}}';
    table([[JSON.stringify(config), JSON.stringify(config.replace('"auth":"disabled"', '"auth":"***"'))]]);
    table([['{"auths":{"registry":{"auth":"disabled"}}}', '{"auths":{"registry":{"auth":"***"}}}'],
      ["env('DB_PASSWORD','made up')", "env('DB_PASSWORD','***')"],
      ['Authorization: Bearer read-only', 'Authorization: ***']]);
  });
  it('masks a PuTTY comment containing a literal backslash in raw and escaped blocks', () => {
    const block = ['PuTTY-User-Key-File-3: test', String.raw`Comment: garden\notes here`, 'Public-Lines: 1', 'AAAA', 'Private-Lines: 1', 'BBBB', 'Private-MAC: 01'].join('\n');
    table([[block + '\nDone', '{key}\nDone'], [JSON.stringify(block + '\nDone'), JSON.stringify('{key}\nDone')]]);
  });
  it('an unquoted value after a quoted pass or key name goes, whatever it looks like', () => {
    table([['"DB_PASS": Correct.Horse.Battery', '"DB_PASS": ***'], ['- "SMTP_PASS": Spring.Time', '- "SMTP_PASS": ***'], ["'db_pass' => Hunter.Two", "'db_pass' => ***"], ['"DB_PASS": (made2up)', '"DB_PASS": ***)']]);
    stays(["const p = ok ? 'dbPass' : cfg.pass;"]);
  });
  it('curly and fullwidth forms after a bare pass name, and a mask inside a value', () => {
    table([['DB_PASS: “a b c”', 'DB_PASS: ***'], ['DB_PASS：made2up', 'DB_PASS：***'], ['DB_PASS=made2up?token=abc', 'DB_PASS=***'], ['DB_PASS:made2up=token：x', 'DB_PASS:***']]);
    stays(['--token ${t.json.token} --url x', 'data-key="${esc(key)}"']);
  });
  it('bearer and basic: mixed-case tokens with dashes, padding in the length, digits alone', () => {
    table([['got bearer P-aZpirnuXNeavY', 'got bearer ***'], ['bearer AbCd-EfGh-IjKl', 'bearer ***'], ['basic Ym9iOmE=', 'basic ***'], ['basic YWI6Y2Q=', 'basic ***'], ['bearer 40805404', 'bearer ***'], ['bearer CDQh-rmc', 'bearer ***']]);
    stays(['a basic step-by-step guide', 'a basic Step-By-Step guide', 'basic read-only access', 'Use basic v2.173.1 or later', 'bearer Abc-Def']);
  });
  it("docker's auth, PascalCase and pw names, and credentials", () => {
    const auth = Buffer.from('sam:made-up').toString('base64');
    expect(redactForPublic(`{"auths":"${auth}"}`, {})).toBe('{"auths":"***"}');
    table([[`{"auths":{"registry.example":{"auth":"${auth}"}}}`, '{"auths":{"registry.example":{"auth":"***"}}}'], ['DbPass=made2up', 'DbPass=***'], ['WifiPass: madeup', 'WifiPass: ***'],
      ['adminPASS=x9', 'adminPASS=***'], ['routerPw=made2up', 'routerPw=***'], ['pw=made2up', 'pw=***'], ['"pw": "made2up"', '"pw": "***"'], ['"credentials": "sam:made-up"', '"credentials": "***"']]);
    stays(['"auth": "oauth"', '"auth": true', "fetch(u, { credentials: 'include' })", 'bypass=on', 'SortKey: name']);
  });
  describe('a PuTTY key file wrapped again, or behind a timestamp or grep -n', () => {
    const b64 = Array.from({ length: 14 }, (_, i) => `AAAA${`MadeUp${i}+Key/`.repeat(8)}`.slice(0, 64)).join('');
    const ppk = (width: number) => ['PuTTY-User-Key-File-2: ssh-rsa', 'Encryption: none', 'Comment: made-up-key', 'Public-Lines: 1', 'AAAAB3NzaC1yc2EAAAAMadeUp', 'Private-Lines: 14',
      ...(b64.match(new RegExp(`.{1,${width}}`, 'g')) ?? []), 'Private-MAC: 0123456789abcdef'];
    for (const width of [32, 30]) {
      it(`wrapped at ${width}`, () => {
        const out = redactForPublic(`${ppk(width).join('\n')}\nDone`, {});
        expect(out).toBe('{key}\nDone');
      });
    }
    it('docker logs --timestamps and grep -n', () => {
      const lines = ppk(64);
      for (const wrap of [(l: string, i: number) => `2026-11-06T10:00:${String(i).padStart(2, '0')}.123456789Z ${l}`, (l: string, i: number) => `${i + 1}:${l}`, (l: string, i: number) => `key.ppk:${i + 1}:${l}`]) {
        const out = redactForPublic(`${lines.map(wrap).join('\n')}\nDone`, {});
        expect(out).not.toContain('MadeUp');
        expect(out.endsWith('Done')).toBe(true);
      }
    });
  });
});

describe('the final review of the HB-0501 fix', () => {
  it("a curly closer ends a value only before a separator, so an apostrophe inside it does not leave the rest", () => {
    const cases: Array<[string, string]> = [
      ['DB_PASSWORD=‘O’Brien2024’ next=1', 'Brien2024'], ['password: ‘Bob’s-fake-dog’', 's-fake-dog'], ['api_key: ‘k’3yValue’', '3yValue'],
      ['token=“abc”def123', 'def123'], ['password: «abc»def', 'abc'], ['"password": ‘Bob’s-fake-dog’', 's-fake-dog'], ['“password”: ‘Bob’s-fake-dog’', 's-fake-dog'],
      ['"dbPass": ‘Bob’s-fake-dog’', 's-fake-dog'], ["password='it's-Secret9'", 'Secret9'], ['password="abc"def123', 'def123'],
    ];
    for (const [text, rest] of cases) expect(redactForPublic(text, {}), text).not.toContain(rest);
    expect(redactForPublic('DB_PASSWORD=‘O’Brien2024’ next=1', {})).toBe('DB_PASSWORD=‘***’ next=1');
    expect(redactForPublic('‘token’: ‘O’Brien2024’, ‘next’: 1', {})).toBe('‘token’: ‘***’, ‘next’: 1');
  });

  it('a quoted value that does end at its quote keeps what follows it', () => {
    expect(redactForPublic('error: invalid token: ‘expired’ (code 401)', {})).toBe('error: invalid token: ‘***’ (code 401)');
    expect(redactForPublic('token=«abc» other=1', {})).toBe('token=«***» other=1');
    expect(redactForPublic('The password “must” be 8 chars', {})).toBe('The password “must” be 8 chars');
    expect(redactForPublic('Its "apiKey": "seed1".', {})).toBe('Its "apiKey": "***".');
    expect(redactForPublic("set `HATCHABOT_PASSWORD='p@ss'`. Then", {})).toBe("set `HATCHABOT_PASSWORD='***'`. Then");
  });

  it('a backslash-escaped double quote in logfmt stays in the value, unless the next setting follows the quote', () => {
    expect(redactForPublic('level=info user=bob token="abc\\" def" next=1', {})).toBe('level=info user=bob token="***" next=1');
    expect(redactForPublic('password="a\\" b"', {})).toBe('password="***"');
    expect(redactForPublic('password="p@ss\\" token="x"', {})).toBe('password="***" token="***"');
    expect(redactForPublic('docker run -e DB_PASSWORD="a b" -e USER=x img', {})).toBe('docker run -e DB_PASSWORD="***" -e USER=x img');
    expect(redactForPublic("password='it\\'s' user=bob", {})).toBe("password='***' user=bob");
  });

  it('an arrow function that builds an object, calls a constant or fills a template is code, and a value after => still goes', () => {
    for (const code of ['tokens.map(token => ({ id: token.id }))', 'token => JSON.parse(token)', 'password => PASSWORD_RE.test(password)', 'token => [token]', 'token => `Bearer ${token}`']) {
      expect(redactForPublic(code, {}), code).toBe(code);
    }
    expect(redactForPublic('token => `s3cret`', {})).toBe('token => ***');
    expect(redactForPublic('password => [hunter22]', {})).not.toContain('hunter22');
  });
});

describe('how long masking takes on what the final review of HB-0501 added', () => {
  // A prefix of numbers read each space as [ \t]*, so a line of digits could be split every way: 8 numbers took 1.7 s,
  // 10 took 19 s. Journal lines of digits were quadratic.
  for (const k of [8, 10, 20, 90, 100]) {
    it(`a PuTTY key line after ${k} numbers, then a line of digits, is fast`, () => {
      const text = `${Array(k).fill('1').join(' ')} x PuTTY-User-Key-File-3: ssh-ed25519\n${'1'.repeat(40)}y\n`;
      expect(cpuMs(() => redactForPublic(text, {}), 250)).toBeLessThan(250);
    });
  }
  it('journal-prefixed PuTTY key lines, each then a line of digits after the date, are fast', () => {
    // Each line is read up to 8,192 characters, so the old cost was about 80 ms a line: 50 of them took 4 s.
    const text = `Nov 06 10:22:33 box app[12]: PuTTY-User-Key-File-3: ssh-ed25519\n${`Nov 06${'1'.repeat(8000)}\n`}`.repeat(50);
    expect(cpuMs(() => redactForPublic(text, {}), 250)).toBeLessThan(250);
  });
  const units = ['password="', 'password="a"b', "password='a'b", 'password=‘a’b', '"password": ‘', '"password": ‘a’b', 'token=«a»b', '’', 'password="x" ', 'pw="a"x ', 'KEY="a"b',
    'token => `', 'token => `${', 'token => ({', 'token => JSON.parse('];
  for (const u of units) {
    const text = u.repeat(Math.ceil(60_000 / u.length)).slice(0, 60_000);
    it(`60,000 characters of ${JSON.stringify(u)} take well under a second`, () => {
      expect(cpuMs(() => redactForPublic(text, {}), 3000)).toBeLessThan(3000);
    });
  }
  it('lines of an opening quote then 4,100 characters with no end are fast', () => {
    const text = `password=“${'x'.repeat(4100)}\n"password": ‘${'x'.repeat(4100)}\n`.repeat(30);
    expect(cpuMs(() => redactForPublic(text, {}), 3000)).toBeLessThan(3000);
  });
});

describe('how long masking takes on what the second review of HB-0501 added', () => {
  const units = ["a='b\\' ", "token='a\\' ", "'\\'", '"a\\" ', 'password="a\\" ', '“', '«', '„', '「', '＂', 'password: “', 'DB_PASS: “', 'DB_PASS：', 'a_pass=“', 'Abc', 'AbcPASS=', 'aBcPw=', 'DbPass=', '"auth":"',
    '"auth":"QUJD', '"credentials":"', 'pw=', 'x ? ', "x ? 'password' : a.b", 'password => q(', 'bearer Ab-', 'basic Ym9=', 'bearer 1234', '${a}', '${', 'DB_PASS=${', 'DB_PASS=a?token=***',
    '1:Private-Lines: 1\n', '2026-11-06T10:00:01Z Private-Lines: 1\n', 'Private-Lines: 1\nAAAA\nAAAA\n', 'Private-Lines: 1\nAAAAAAAAAAAAAAAAAAAAAAAA1\n', 'AAAA\n'];
  const singles: Array<[string, string]> = [
    ['Private-Lines: 1 then base64 lines with no MAC', `Private-Lines: 1\n${'AAAA\n'.repeat(12_000)}`],
    ['Private-Lines: 1 then 30-wide base64 lines', `Private-Lines: 1\n${`${'Ab1+'.repeat(7)}Ab\n`.repeat(2_000)}`],
    ['a 200-character numbered prefix', `${'1 '.repeat(100)}Private-Lines: 1\n${`${'2 '.repeat(100)}AAAA\n`.repeat(250)}`],
    ['a quote then 60,000 capitals', `"${'A'.repeat(60_000)}`],
    ['a name then 60,000 capitals and PASS', `a${'A'.repeat(60_000)}PAS=`],
  ];
  for (const [what, text] of [...units.map((u) => [JSON.stringify(u), u.repeat(Math.ceil(60_000 / u.length)).slice(0, 60_000)] as [string, string]), ...singles]) {
    it(`60,000 characters of ${what} take well under a second`, () => {
      expect(cpuMs(() => redactForPublic(text, {}), 3000)).toBeLessThan(3000);
    });
  }
});

describe('how long masking takes on what the review of HB-0501 added', () => {
  const units = ['“', '“password”: “', '‘token’：', '：', 'password：', '"password"：“a', '? ', "? 'api-key' : ", "? 'pass' : a.b ", '?\t', 'aB', '"aB', 'dbPass=', '"dbPass":', 'a_Key=', '"a_KEY":', 'Garden_Key=',
    'token => ', 'token => token && ', 'password => !', 'password => (', 'x => x.y ', "mysql -p'a'\\''", 'mysql -p"\\', 'mysql -p\\', "sshpass -p 'a'", 'bearer a1', 'basic a-b-', 'Bearer v1.2.', '> ',
    '> PuTTY-User-Key-File-3: x\n', '> Private-Lines: 1\n> AAAA\n', 'Nov 06 box app[12]: Private-Lines: 1\n', '     1\tPrivate-Lines: 1\n', 'Private-Lines: 0\n', 'Private-Lines: 9999\nAAAA\n', 'Private-Lines: 1\n\n',
    'Private-Lines: 1\nok\n', 'PuTTY-User-Key-File-3: x\nComment: x\n', 'Private-Lines: 1\\nAAAA\\n', '\\\\\\\\\\\\\\"', '\\\\\\"pass\\\\\\":\\\\\\"a\\\\\\\\\\\\\\"', "'it\\'", "password='a\\"];
  const singles: Array<[string, string]> = [
    ['a quote then aB… with no end', `"${'aB'.repeat(30_000)}`],
    ['aB… then =', `${'aB'.repeat(30_000)}=`],
    ['? then 60,000 spaces and a name', `?${' '.repeat(60_000)}'api-key' : a.b`],
    ['token => token then 60,000 spaces', `token => token${' '.repeat(60_000)}&&`],
    ['Private-Lines: 1 then one 60,000-character line', `Private-Lines: 1\n${'A'.repeat(60_000)}`],
    ['a PuTTY line then 9,000-character lines', `PuTTY-User-Key-File-3: x\n${`${'A'.repeat(9000)}\n`.repeat(7)}`],
    ['a 200-character prefix then header lines', `${'x '.repeat(100)}Private-Lines: 1\n${`${'x '.repeat(100)}Comment: y\n`.repeat(250)}`],
    ['\\"token\\":\\" then runs of 15 backslashes', `\\"token\\":\\"${'abc\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"'.repeat(3000)}`],
    ['mysql -p then 60,000 characters of shell pieces', `mysql -p${"'a'\\x\"b\"".repeat(6000)}`],
  ];
  for (const [what, text] of [...units.map((u) => [JSON.stringify(u), u.repeat(Math.ceil(60_000 / u.length)).slice(0, 60_000)] as [string, string]), ...singles]) {
    it(`60,000 characters of ${what} take well under a second`, () => {
      // CPU time, which a busy machine does not stretch. Each takes under 0.1 s here.
      expect(cpuMs(() => redactForPublic(text, {}), 3000)).toBeLessThan(3000);
    });
  }
});

describe('how long masking takes on what HB-0501 added', () => {
  const units = ['\\', '\\"', '\\\\"', '"\\', '\\"token\\":', '\\"token\\":\\"', '\\\\\\"token\\\\\\":\\\\\\"', '"pass":"', '"pass":"\\', '"pass":"a\\"', '\\"pass\\":\\"a\\\\\\"', '\\\\"pass\\":"', "'token' => ", 'password => ', 'password =>', ':token=>', '=>', '= ', ' ', '"', "'", '\\\\\\"',
    'bearer ', 'bearer a1 ', 'Basic ', 'basic a', "mysql -p'", 'mysql -p"a ', "sshpass -p '", 'PuTTY-User-Key-File-1:', 'PuTTY-User-Key-File-1:\n', 'PuTTY-User-Key-File-1:\nAAAA\n', 'Private-Lines: 1\n', 'Private-Lines: 1\\n', 'Comment: x\n', 'Private-Lines:',
    'glpat-', 'glpat-aaaaaaaa', 'hf_', 'hf_a', 'ghp_', 'github_pat_', 'TOKEN2=', 'API_KEY_2=', 'a_', 'token_', 'secret_key_base', '"a_', '"KEY":', '"x_key":"'];
  const singles: Array<[string, string]> = [
    ['"token": then 60,000 backslashes', `"token":${'\\'.repeat(60_000)}`],
    ['"token": " then 60,000 backslashes', `"token": "${'\\'.repeat(60_000)}`],
    ['\\"token\\":\\" then 60,000 backslashes', `\\"token\\":\\"${'\\'.repeat(60_000)}`],
    ['\\"token\\":\\" then escaped quotes', `\\"token\\":\\"${'\\\\\\"'.repeat(15_000)}`],
    ['password then 60,000 spaces and =>', `password${' '.repeat(60_000)}=>`],
    ['"pass" then 60,000 spaces', `"pass"${' '.repeat(60_000)}`],
    ['hf_ then 60,000 letters', `hf_${'a'.repeat(60_000)}`],
    ['a quote then 60,000 name characters', `"${'a_'.repeat(30_000)}"`],
    ['a PuTTY line then 60,000 letters', `PuTTY-User-Key-File-1:\n${'A'.repeat(60_000)}`],
    ['a PuTTY line then lines too long for base64', `PuTTY-User-Key-File-1:\n${`${'A'.repeat(129)}\n`.repeat(460)}`],
  ];
  for (const [what, text] of [...units.map((u) => [JSON.stringify(u), u.repeat(Math.ceil(60_000 / u.length)).slice(0, 60_000)] as [string, string]), ...singles]) {
    it(`60,000 characters of ${what} take well under a second`, () => {
      // CPU time, which a busy machine does not stretch. Each takes under 0.1 s here.
      expect(cpuMs(() => redactForPublic(text, {}), 3000)).toBeLessThan(3000);
    });
  }
});

// Stream S72: what the review of stream S68 and the release review of wave 5 found the masking still let through.
describe("leaks a review of stream S72 found stay masked, as main masks them", () => {
  // Main's masking of each, which no change may show more of: a spaced colon before the next setting's quoted value,
  // a dotted password after `: `, a path field whose words after a colon start like a message, a one-letter share
  // host after an option, and a file URL's drive with nothing after it.
  it.each([
    ['password : TOKEN="plum pie"', 'password : TOKEN="***"'],
    ['DB_PASS: plum.pie', 'DB_PASS: ***'],
    ['{"path":"/srv/archive.zip: is a family album.pdf"}', '{"path":"{path}"}'],
    ['gcc -I\\\\a\\Kitchen\\plans x.c', 'gcc -I{path} x.c'],
    ['file:///C:/', 'file://{path}'],
  ])('%s', (text, masked) => {
    expect(redactForPublic(text, {})).toBe(masked);
  });
  it('the shared masking keeps the next setting\'s quoted value masked after a spaced colon', () => {
    expect(redactSecrets('password : TOKEN="plum pie"')).not.toContain('plum');
  });
  // The release review of the wave: a personal file's name before a trailing glob, judged with the glob; another
  // path's lead after an escaped separator; an escaped-slash path before one; and a quoted message whose words go on
  // past the twelve the message's start is read by, into a folder.
  it.each([
    ['ls /tmp/scan-2026.pdf*', 'ls {path}*'], ['ls /app/uploads/fernsby.jpg*', 'ls {path}*'], ['rm /home/node/fernsby.docx*', 'rm {path}*'],
    ['ls ~/.cache/fernsby.pdf*', 'ls ~/{path}*'], ['ls /tmp/fernsby.pdf.*', 'ls {path}.*'], ['ls /tmp/scan.pdf** x', 'ls {path}** x'],
    ['ls /usr/lib/fernsby.pdf*', 'ls /usr/lib/{path}*'], ['ls /usr/share/doc/x.pdf.*', 'ls /usr/share/doc/{path}.*'],
    ['ls /opt/homebrew/fernsby.pdf*', 'ls /opt/homebrew/{path}*'], ['ls /home/node/uploads/fernsby-passport.jpg*', 'ls {path}*'],
    // Between quotes the glob was the path's, and stays masked with it.
    ['see `/srv/Fernsby/x.*`', 'see `{path}`'], ['"~/Fernsby/*"', '"~/{path}"'],
    ['ls /srv/Albums\\;C:/Fernsby.pdf', 'ls {path};{path}'], ['cp /srv/a\\>C:/Taxes.pdf', 'cp {path}>{path}'],
    ['ls /srv/a\\;C:\\Fernsby.pdf', 'ls {path};{path}'], ['ls /srv/a\\;smb://nas/Fernsby.pdf', 'ls {path};smb://{path}'],
    ['ls /srv/a\\;/srv/Fernsby.pdf', 'ls {path}'],
    ['\\/srv\\/Fernsby\\/x.pdf \\;C:/', '{path} \\;C:/'], ['\\/srv\\/Fernsby\\/x.pdf \\;b/c', '{path} \\;b/c'],
    // Older (main showed it too): a * before a drive's colon, which the path cannot read past.
    ['ls /srv/a*C:/Fernsby.pdf', 'ls {path}*{path}'],
    ['"/srv/backup.tar: failed a b c d e f g h i j k l Smith Family/x.pdf"', '"{path}"'],
    ['"/srv/backup.tar: failed a b c d e f g h i j k l m n /srv/x"', '"{path}"'],
  ])('%s', (text, masked) => {
    expect(redactForPublic(text, {})).toBe(masked);
  });
});

describe('paths stuck to an option, in a file URL, with an escaped separator, and a surname in a name field (HB-1997)', () => {
  const table = (rows: ReadonlyArray<readonly [string, string]>, c: Parameters<typeof redactForPublic>[1] = {}) => { for (const [a, b] of rows) expect(redactForPublic(a, c), a).toBe(b); };
  const stays = (rows: readonly string[], c: Parameters<typeof redactForPublic>[1] = {}) => { for (const a of rows) expect(redactForPublic(a, c), a).toBe(a); };
  it('a UNC path stuck to an option, a host of one character too, and a drive in a file URL, its root too', () => {
    table([
      ['gcc -I\\\\nas\\Fernsby\\headers x.c', 'gcc -I{path} x.c'], ['-I\\\\nas\\Fernsby\\headers', '-I{path}'], ['-I\\\\a\\Kitchen\\plans', '-I{path}'],
      ['file:///C:/Fernsby%20Family', 'file://{path}'], ['see file:///C:/Fernsby%20Family/x.pdf now', 'see file://{path} now'],
      ['open file://D:/Fernsby Family/x.pdf failed', 'open file://{path} failed'], ['see file:///C:/ now', 'see file://{path} now'],
    ]);
    // A file URL with no drive and nothing after it is no path.
    stays(['the page opens here as file://, where no address names it', "lead === 'file://' || x"]);
  });
  it('a ; | < or > a backslash escapes is more of the folder; one standing alone still ends the path', () => {
    table([
      ['ls /srv/Albums\\;Fernsby/photos', 'ls {path}'], ['ls /srv/My Albums\\;Fernsby/photos', 'ls {path}'],
      ['cat /srv/Albums\\|Fernsby/x.pdf', 'cat {path}'], ['cp /srv/a\\<b\\>/Fernsby x', 'cp {path} x'], ['ls /srv/Albums\\;Fernsby.pdf', 'ls {path}'],
      // The shell's word: an escaped space is in it, and an odd run of backslashes escapes the ; (an even one does not).
      ['open /srv/a\\;Fernsby\\ Family/folder', 'open {path}'], ['ls /srv/a\\\\\\;Fernsby/c', 'ls {path}'], ['ls /srv/a\\\\;Fernsby/c', 'ls {path};Fernsby/c'],
      ['/srv/Smith|Jones/x.pdf', '{path}|Jones/x.pdf'],
    ]);
    // A regex's \| and \> at a word's end are the regex's.
    stays(['cat /var/run/docker.sock | grep x', 'cmd 2>/dev/null; ls', String.raw`yaml.match(/- name: Pull\n\s+run: \|\n((?: {10}[^\n]+\n)+)/)`, String.raw`sed 's/a\|b/c/' x`]);
  });
  it("a household member's everyday-word name part in capitals, in a field named for a person's name", () => {
    const c = { people: ['Rose Brown', 'Will Page'] };
    table([
      ['surname=BROWN', 'surname={name}'], ['"last_name": "BROWN"', '"last_name": "{name}"'], ['first_name: WILL', 'first_name: {name}'],
      ['displayName=WILL', 'displayName={name}'], ['family-name = BROWN, given-name = ROSE', 'family-name = {name}, given-name = {name}'],
    ], c);
    // Alone, and in any other field, capitals stay: code and logs write words that way.
    stays(['BROWN', 'PAGE_SIZE=40', 'status=WILL_RETRY', 'colour=BROWN', 'name=PAGE_SIZE'], c);
  });
});

describe('a message after a file name: told by a known error phrase, kept inside quotes, any extension (HB-1998, HB-2004)', () => {
  const table = (rows: ReadonlyArray<readonly [string, string]>, c: Parameters<typeof redactForPublic>[1] = {}) => { for (const [a, b] of rows) expect(redactForPublic(a, c), a).toBe(b); };
  const stays = (rows: readonly string[], c: Parameters<typeof redactForPublic>[1] = {}) => { for (const a of rows) expect(redactForPublic(a, c), a).toBe(a); };
  it('a quoted JSON message keeps its diagnostic, the path masked', () => {
    table([
      ['{"message":"/srv/data/x.conf: permission denied while saving backup.tar"}', '{"message":"{path}: permission denied while saving backup.tar"}'],
      ['{"message":"/srv/Fernsby Family/x.conf: no such file or directory"}', '{"message":"{path}: no such file or directory"}'],
      ["log('/srv/data/x.json: unexpected token at line 3')", "log('{path}: unexpected token at line 3')"],
      // Words that are no message, or a separator: the whole quoted text is the path, as before.
      ['"/srv/Archive.zip: Fernsby/records.pdf"', '"{path}"'], ['"/srv/Archive.zip: the fernsby tax returns.pdf"', '"{path}"'],
    ]);
  });
  it('a field named for a path is the path whole; only a whole error phrase starts a message, never `is a` alone', () => {
    // The same text in a path field and in a message field.
    table([
      ['{"path":"/srv/x.conf: is a directory"}', '{"path":"{path}"}'], ['{"message":"/srv/x.conf: is a directory"}', '{"message":"{path}: is a directory"}'],
      ['{"path":"/srv/archive.zip: is a family album.pdf"}', '{"path":"{path}"}'], ['{"message":"/srv/archive.zip: is a family album.pdf"}', '{"message":"{path}"}'],
      ['{"file":"/srv/x.conf: permission denied"}', '{"file":"{path}"}'], ['{\\"path\\":\\"/srv/x.conf: permission denied\\"}', '{\\"path\\":\\"{path}\\"}'],
      [String.raw`{\\"path\\":\\"/srv/x.conf: permission denied\\"}`, String.raw`{\\"path\\":\\"{path}\\"}`],
      ['/srv/x.zip: is a family album.pdf', '{path}'], ['/srv/x.zip: is not a fernsby album.pdf', '{path}'], ['/srv/x.zip: not an album.pdf', '{path}'],
      ['/srv/x.conf: is a directory', '{path}: is a directory'], ['/srv/x.conf: is not a directory', '{path}: is not a directory'],
      ['/srv/x.conf: not a regular file', '{path}: not a regular file'],
    ]);
  });
  it('an extension in capitals is no file\'s name before a message: the folder may go on, in any field, as main had it (HB-2021)', () => {
    table([
      ['/srv/data/x.CONF: permission denied while saving backup.tar', '{path}'],
      ['{"message":"/srv/data/x.CONF: permission denied while saving backup.tar"}', '{"message":"{path}"}'],
      ['{"message":"/srv/data/IMG_0001.JPG: no space left on device"}', '{"message":"{path}"}'],
      ['"/srv/x.CONF: failed family photos.zip"', '"{path}"'], ['"/srv/x.CONF: failed"', '"{path}"'],
      ['/srv/Fernsby.Family: permission denied while saving backup.tar', '{path}'],
    ]);
  });
  it('only a known error phrase starts a message: other lowercase words with a file after them are more of the path', () => {
    table([
      ['/srv/backup.tar: the fernsby tax returns.pdf', '{path}'], ['/srv/backup.tar: for holly roe/records.pdf', '{path}'],
      ['/srv/archive.zip: with fernsby family photos.zip', '{path}'],
    ]);
    stays(['/app/src/x.ts: failed reading config.json', '/tmp/x.log: could not write out.txt', '/tmp/x.json: unexpected token in config.json',
      '/tmp/run.sh: line 3: tar: command not found', '/tmp/x.conf: no such file or directory: y.conf']);
    table([['/srv/data/x.conf: permission denied while saving backup.tar', '{path}: permission denied while saving backup.tar']]);
  });
  it('a trailing * goes with its path, an extension\'s glob too, shown after the mask, and the path reads on past a space after it', () => {
    table([
      ['rm -rf /srv/Fernsby/*', 'rm -rf {path}*'], ['ls /srv/Fernsby* Family/x.pdf', 'ls {path}'], ['ls /srv/logs/*.', 'ls {path}*.'],
      ['ls /srv/logs/** done', 'ls {path}** done'], ['(see /srv/Fernsby/*)', '(see {path}*)'], ['rm /srv/Fernsby/*; ls', 'rm {path}*; ls'],
      ['rm /srv/Fernsby/x.*', 'rm {path}.*'], ['rm /srv/Fernsby/x.* now', 'rm {path}.* now'],
      // A quoted message is kept only when all of it is: a capital or a separator past the first twelve words is more path.
      ['"/srv/backup.tar: failed to read the fernsby folder"', '"{path}: failed to read the fernsby folder"'],
    ]);
    // A regex's .* with more of the pattern after it stays the regex's.
    stays(['ls /usr/lib/*', 'ls /tmp/build/*', String.raw`/Cache reads\s*851M/`, '**bold** and *em*', 'grep "^/a.*$" x', String.raw`sed 's/a.*b/c/' x`,
      'expect(x).toMatch(/Restore and rebuild it.* or delete it/);']);
  });
});

describe('a name field read to its closing quote or the next assignment, and only the old words start a message (HB-2019, HB-2021)', () => {
  const table = (rows: ReadonlyArray<readonly [string, string]>, c: Parameters<typeof redactForPublic>[1] = {}) => { for (const [a, b] of rows) expect(redactForPublic(a, c), a).toBe(b); };
  const stays = (rows: readonly string[], c: Parameters<typeof redactForPublic>[1] = {}) => { for (const a of rows) expect(redactForPublic(a, c), a).toBe(a); };
  const c = { people: ['Rose Brown', 'Will Page'] };
  it('a quoted name field is read to its closing quote, past escaped and doubled ones, whatever is between', () => {
    table([
      ['displayName="BROWN, ROSE"', 'displayName="{name}, {name}"'], ['"full_name": "BROWN, ROSE"', '"full_name": "{name}, {name}"'],
      ["surname='BROWN; ROSE'", "surname='{name}; {name}'"], ['display_name="PAGE (WILL)" status=ok', 'display_name="{name} ({name})" status=ok'],
      ['nickname="O\'BROWN, ROSE"', 'nickname="O\'{name}, {name}"'],
      // JSON's escaped quotes and backslashes, and YAML's doubled quote.
      ['{"displayName":"BROWN \\"alias\\", ROSE"}', '{"displayName":"{name} \\"alias\\", {name}"}'],
      ['{"displayName":"BROWN \\\\\\" x", "given_name":"ROSE"}', '{"displayName":"{name} \\\\\\" x", "given_name":"{name}"}'],
      ['{"displayName":"BROWN \\\\", "status":"WILL"}', '{"displayName":"{name} \\\\", "status":"WILL"}'],
      ["displayName: 'O''BROWN, ROSE'", "displayName: 'O''{name}, {name}'"], ["surname='' status=WILL", "surname='' status=WILL"],
    ], c);
    // A long name, its escapes and its parts at both ends: read to its closing quote, not to a count of characters.
    const long = `PAGE ${'\\"the elder\\" of the house, '.repeat(6)}WILL`;
    expect(long.length).toBeGreaterThan(150);
    expect(redactForPublic(`{"displayName":"${long}", "status":"WILL"}`, c)).toBe(`{"displayName":"{name} ${'\\"the elder\\" of the house, '.repeat(6)}{name}", "status":"WILL"}`);
    // Past the bound with no closing quote yet, the rest of the line is the name's, as far as anyone can tell.
    const longer = `BROWN ${'of the house '.repeat(20)}ROSE`;
    expect(redactForPublic(`displayName="${longer}" status=WILL`, c)).toBe(`displayName="{name} ${'of the house '.repeat(20)}{name}" status={name}`);
    // A quote with no match on the line: read as one with none, to a separator after `=`, to the line's end after a colon.
    table([['displayName="BROWN, ROSE', 'displayName="{name}, ROSE'], ['displayName: "BROWN, ROSE', 'displayName: "{name}, {name}']], c);
  });
  it('an unquoted name field ends at the next assignment, at its start too, and the next field is read on its own', () => {
    table([
      ['surname=BROWN status=WILL', 'surname={name} status=WILL'], ['last_name: BROWN level: WILL', 'last_name: {name} level: WILL'],
      ['surname=BROWN given_name=ROSE', 'surname={name} given_name={name}'], ['surname=BROWN  given-name = ROSE', 'surname={name}  given-name = {name}'],
      ['surname= status=WILL', 'surname= status=WILL'], ['surname=\tstatus=WILL', 'surname=\tstatus=WILL'], ['surname=BROWN\tstatus=WILL', 'surname={name}\tstatus=WILL'],
      ['"displayName": null, "status": "WILL"', '"displayName": null, "status": "WILL"'],
      // A part of the name written like a field's name is still the name's, a part of a hyphenated one too.
      ['full_name=BROWN ROSE: admins', 'full_name={name} {name}: admins'], ['surname=BROWN at 10:30', 'surname={name} at 10:30'],
      // A URL's scheme or a host's port is no assignment.
      ['surname=BROWN https://example.org/WILL', 'surname={name} https://example.org/{name}'], ['surname=BROWN desk:443 WILL', 'surname={name} desk:443 {name}'],
      // The next field's name can be two words, with any spaces between, the first before the assignment the value ends at.
      ['surname=BROWN given name: ROSE', 'surname={name} given name: {name}'], ['surname=BROWN display name=WILL x=1', 'surname={name} display name={name} x=1'],
      ['surname=BROWN given  name: ROSE', 'surname={name} given  name: {name}'], ['surname=BROWN given\tname: ROSE', 'surname={name} given\tname: {name}'],
      ['surname=BROWN family \t name: ROSE', 'surname={name} family \t name: {name}'],
      // A key that ends in `name` does not end the value: it may be the end of a field's name written another way.
      [String.raw`surname=BROWN family \t name: ROSE`, String.raw`surname={name} family \t name: {name}`], ['surname=BROWN name=WILL', 'surname={name} name={name}'],
      ['surname=BROWN filename=WILL.txt', 'surname={name} filename={name}.txt'],
      // After a colon (YAML), the value runs to the line's end or the next assignment: a comma is the name's.
      ['displayName: BROWN, ROSE', 'displayName: {name}, {name}'], ['displayName: BROWN, status: WILL', 'displayName: {name}, status: WILL'],
    ], c);
    table([['full_name=MAY BROWN-PAGE: guests', 'full_name={name} {name}-{name}: guests'], ['full_name=MAY BROWN-PAGE guests', 'full_name={name} {name}-{name} guests']],
      { people: ['Rose May Brown-Page'] });
    stays(['status=WILL', 'colour=BROWN mode=WILL', 'displayName=Quincy'], c);
  });
  it('a field named for a message has no rule of its own: only main\'s words in lowercase, after a lowercase extension, start one', () => {
    const later = 'smith photos.zip';
    for (const word of ['unrecognized', 'unrecognised', 'undefined', 'illegal', 'forbidden', 'unauthorized', 'unreadable', 'aborted', 'interrupted', 'killed',
      "didn't", 'expected', 'stale', 'read-only', 'readonly', 'overflow', 'exceeded', 'mismatch', 'access denied', 'PERMISSION DENIED', 'Permission denied']) {
      table([[`/srv/x.zip: ${word} ${later}`, '{path}'], [`"/srv/x.zip: ${word} ${later}"`, '"{path}"'], [`{"message":"/srv/x.zip: ${word} ${later}"}`, '{"message":"{path}"}'],
        [`{"error":"/srv/x.zip: ${word} ${later}"}`, '{"error":"{path}"}']]);
    }
    table([
      ['{"message":"/srv/x.conf: Permission denied while saving backup.tar"}', '{"message":"{path}"}'],
      ['{"error":"/srv/data/x.conf: Is a directory"}', '{"error":"{path}"}'],
      ['{"message":"/srv/x.conf: failed while saving /srv/backup/y.tar"}', '{"message":"{path}"}'],
      ['{"message":"/srv/x.conf: permission denied while saving backup.tar"}', '{"message":"{path}: permission denied while saving backup.tar"}'],
      ['{"msg":"/srv/a.conf: Failed for member will on host desk:443"}', '{"msg":"{path}"}'],
    ]);
    // With nothing later like a file, the path ends at the colon whatever the word, as it did.
    table([['/srv/x.js: undefined is not a function', '{path}: undefined is not a function'], ['/srv/data/IMG_0001.JPG: failed', '{path}: failed']]);
    table([['/srv/x.conf: permission denied while saving backup.tar', '{path}: permission denied while saving backup.tar'], ['"/srv/x.conf: no such file or directory"', '"{path}: no such file or directory"'],
      ['/srv/x.conf:\tpermission denied while saving backup.tar', '{path}:\tpermission denied while saving backup.tar']]);
  });
  it('a file URL is one with its scheme in any case, one slash or a host before its drive, and so is every other scheme', () => {
    table([
      ['File:///C:/Quincy', 'file://{path}'], ['FILE:///C:/Fernsby%20Family/x.pdf', 'file://{path}'], ['see File:///C:/ now', 'see file://{path} now'],
      ['open FILE://D:/Fernsby Family/x.pdf failed', 'open file://{path} failed'], ['File:///srv/Fernsby/x.pdf', 'file://{path}'],
      ['FILE://nas/Fernsby/x.pdf', 'file://{path}'], ['fIlE:///C:/Quincy', 'file://{path}'], ['fIlE:///srv/Fernsby/x.pdf', 'file://{path}'],
      ['FILE:/C:/Quincy', 'file://{path}'], ['file:/C:/Quincy', 'file://{path}'], ['FILE://localhost/C:/Quincy', 'file://{path}'],
      ['file://localhost/C:/Quincy/x.pdf', 'file://{path}'], ['see file://localhost/C:/ now', 'see file://{path} now'],
      ['SMB://nas/Fernsby/x.pdf', 'SMB://{path}'], ['S3://bucket/Fernsby/x.pdf', 'S3://{path}'], ['Sftp://h/Fernsby/x', 'Sftp://{path}'],
      ['WebDavs://h/Fernsby/x', 'WebDavs://{path}'], ['NFS://h/Fernsby', 'NFS://{path}'], ['UNIX:///run/Fernsby/x.sock', 'UNIX://{path}'],
    ]);
    stays(['File:///usr/lib/x.so', 'the page opens here as FILE://, where no address names it', 'https://example.org/Fernsby/x']);
  });
});

describe('a field read as its escaped form says, its key carried to the value, and paths joined or long masked whole (HB-2024)', () => {
  const table = (rows: ReadonlyArray<readonly [string, string]>, c: Parameters<typeof redactForPublic>[1] = {}) => { for (const [a, b] of rows) expect(redactForPublic(a, c), a).toBe(b); };
  const stays = (rows: readonly string[], c: Parameters<typeof redactForPublic>[1] = {}) => { for (const a of rows) expect(redactForPublic(a, c), a).toBe(a); };
  const c = { people: ['Rose Brown', 'Will Page'] };
  it('a person\'s name field in escaped JSON is read as the JSON it stands for, to its own closing quote, a level down too', () => {
    table([
      [String.raw`{\"displayName\":\"BROWN, ROSE\"}`, String.raw`{\"displayName\":\"{name}, {name}\"}`],
      [String.raw`"{\"displayName\":\"BROWN, ROSE\"}"`, String.raw`"{\"displayName\":\"{name}, {name}\"}"`],
      [String.raw`"{\\\"surname\\\":\\\"BROWN; ROSE\\\"}"`, String.raw`"{\\\"surname\\\":\\\"{name}; {name}\\\"}"`],
      // A quote escaped inside the escaped value is the value's; its own closing quote ends it, and the next field is not a name's.
      [String.raw`{\"displayName\":\"BROWN \\\"alias\\\", ROSE\"}`, String.raw`{\"displayName\":\"{name} \\\"alias\\\", {name}\"}`],
      [String.raw`{\"displayName\":\"BROWN\", \"status\":\"WILL\"}`, String.raw`{\"displayName\":\"{name}\", \"status\":\"WILL\"}`],
      [String.raw`{\"displayName\":\"BROWN \\\\\", \"status\":\"WILL\"}`, String.raw`{\"displayName\":\"{name} \\\\\", \"status\":\"WILL\"}`],
      // The value's own closing quote has its level's backslash after an escaped backslash: WILL is past it.
      [String.raw`{\"displayName\":\"BROWN \\\\\" WILL\"}`, String.raw`{\"displayName\":\"{name} \\\\\" WILL\"}`],
    ], c);
  });
  it('a name field with an escaped quote after a plain key\'s colon is read to the line\'s end, as main read it', () => {
    table([
      [String.raw`displayName: \"BROWN\" ROSE`, String.raw`displayName: \"{name}\" {name}`],
      [String.raw`displayName:\"\"BROWN\"`, String.raw`displayName:\"\"{name}\"`],
      [String.raw`displayName:\"\"BROWN\" ROSE`, String.raw`displayName:\"\"{name}\" {name}`],
      [String.raw`surname: \'BROWN\' ROSE`, String.raw`surname: \'{name}\' {name}`],
      [String.raw`displayName: \"BROWN\" # ROSE`, String.raw`displayName: \"{name}\" # {name}`],
      [String.raw`displayName:\"BROWN \"alias\" ROSE\"`, String.raw`displayName:\"{name} \"alias\" {name}\"`],
      [String.raw`displayName: \\\"BROWN\\\" ROSE`, String.raw`displayName: \\\"{name}\\\" {name}`],
      [`displayName:${' '.repeat(40)}\\"BROWN\\" ROSE`, `displayName:${' '.repeat(40)}\\"{name}\\" {name}`],
      [String.raw`"displayName": \"BROWN\" ROSE`, String.raw`"displayName": \"{name}\" {name}`],
    ], c);
  });
  it('a person\'s name field\'s value on the lines below its key, as a YAML block or a value on the next line, is the field\'s', () => {
    table([
      ['displayName: |\n  BROWN, ROSE\nstatus: WILL\n', 'displayName: |\n  {name}, {name}\nstatus: WILL\n'],
      ['displayName: >-\n    BROWN,\n    ROSE\n', 'displayName: >-\n    {name},\n    {name}\n'],
      ['- displayName: |\n    BROWN\n  status: WILL\n', '- displayName: |\n    {name}\n  status: WILL\n'],
      ['  displayName: |2 # was ROSE\n\n     ROSE\n  status: WILL', '  displayName: |2 # was {name}\n\n     {name}\n  status: WILL'],
      // A comment on the key's own line is the field's too, as main read it.
      ['displayName: # was BROWN\n  WILL\n', 'displayName: # was {name}\n  {name}\n'], ['displayName: | # BROWN\n  WILL\n', 'displayName: | # {name}\n  {name}\n'],
      ['- displayName: # BROWN, ROSE\n    WILL\n', '- displayName: # {name}, {name}\n    {name}\n'], ['displayName: >-   # ROSE\n\n  PAGE\n', 'displayName: >-   # {name}\n\n  {name}\n'],
      ['displayName:\n  BROWN, ROSE\nstatus: WILL', 'displayName:\n  {name}, {name}\nstatus: WILL'],
      ['{\n  "displayName":\n    "BROWN, ROSE",\n  "status": "WILL"\n}', '{\n  "displayName":\n    "{name}, {name}",\n  "status": "WILL"\n}'],
    ], c);
    // A key with nothing under it, or a setting with `=`, takes nothing from the next line.
    stays(['displayName:\nstatus: WILL', 'displayName: |\nstatus: WILL', 'surname=\n  WILL'], c);
  });
  it('a path field in an escaped JSON string has this install\'s folders and its home masked first, as everywhere', () => {
    table([[String.raw`{"file":"\/opt\/homebrew\/var\/rivergate\/nightly.tar"}`, String.raw`{"file":"{path}\/nightly.tar"}`]], { paths: ['/opt/homebrew/var/rivergate'] });
    table([[String.raw`{"file":"\/tmp\/rivergate"}`, '{"file":"{path}"}'], [String.raw`"{\"path\":\"\/tmp\/rivergate\\/nightly.tar\"}"`, String.raw`"{\"path\":\"{path}\\\/nightly.tar\"}"`]], { paths: ['/tmp/rivergate'] });
    table([[String.raw`{"path":"\/usr\/lib\/rivergate\/Quincy Family\/x.pdf"}`, '{"path":"{path}"}']], { paths: ['/usr/lib/rivergate'] });
    table([[String.raw`{"path":"\/nix\/store\/rivergate\/x.pdf"}`, String.raw`{"path":"{path}\/x.pdf"}`]], { paths: ['/nix/store/rivergate'] });
    table([[String.raw`{"cwd":"\/home\/pat"}`, '{"cwd":"~"}'], [String.raw`{"path":"/home/pat/hatchabot-data/x.db\n"}`, '{"path":"~/hatchabot-data/{path}"}']], { home: '/home/pat' });
  });
  it('a path field\'s JSON string kept whole is read as any string, so a second path in it is masked as main masked it', () => {
    table([
      [String.raw`{"PYTHONPATH":"\/usr\/lib\/python3:\/srv\/rivergate\/scripts"}`, String.raw`{"PYTHONPATH":"\/usr\/lib\/{path}"}`],
      [String.raw`{"mount":"\/nix\/store\/abc:\/mnt\/rivergate"}`, String.raw`{"mount":"\/nix\/store\/{path}"}`],
      [String.raw`{"dir":"\/tmp\/abc:\/srv\/rivergate\/x"}`, String.raw`{"dir":"\/tmp\/abc:{path}"}`],
      [String.raw`{"path":"/usr/lib/python3:\n/srv/rivergate/x"}`, '{"path":"/usr/lib/{path}"}'],
      [String.raw`{"path":"\/opt\/homebrew\/lib:\/srv\/Rivergate\/x"}`, String.raw`{"path":"\/opt\/homebrew\/{path}"}`],
      [String.raw`{"dir":"\/usr\/lib\/abc:\\\\nas\\fernsby"}`, String.raw`{"dir":"\/usr\/lib\/{path}"}`],
      [String.raw`{"path":"\u002fopt\u002fhomebrew\u002flib?~\u002fFernsby\u002fx"}`, String.raw`{"path":"\u002fopt\u002fhomebrew\u002flib?~\{path}"}`],
      [String.raw`{"msg":"{\"path\":\"\\/usr\\/lib\\/python3:\\/srv\\/rivergate\\/scripts\"}"}`, String.raw`{"msg":"{\"path\":\"\\\/usr\\\/lib\\\/{path}\"}"}`],
      [String.raw`path: "\/usr\/lib\/python3:\/srv\/rivergate\/scripts"`, String.raw`path: "\/usr\/lib\/{path}"`],
    ]);
  });
  it('a path field\'s key is carried to its value across spaces, newlines and a JSON writer\'s escapes', () => {
    table([
      [`"error_path":${' '.repeat(40)}"/srv/x.conf: failed family photos.zip"`, `"error_path":${' '.repeat(40)}"{path}"`],
      ['"error_path":\n  "/srv/x.conf: failed family photos.zip"', '"error_path":\n  "{path}"'],
      [String.raw`{"error_path":"\/srv\/x.conf: failed family photos.zip"}`, String.raw`{"error_path":"{path}"}`],
      [String.raw`{"error_path": "\/srv\/x.conf: failed family photos.zip"}`, String.raw`{"error_path": "{path}"}`],
      [String.raw`"{\"error_path\":\"\\/srv\\/x.conf: failed family photos.zip\"}"`, String.raw`"{\"error_path\":\"{path}\"}"`],
      [String.raw`{\"error_path\":\"\\/srv\\/x.conf: failed family photos.zip\"}`, String.raw`{\"error_path\":\"{path}\"}`],
      // A JSON string's \t or \n between the name and the value, read as the string reads.
      [String.raw`"{\"error_path\":\t\"\/srv\/x.conf: failed family photos.zip\"}"`, String.raw`"{\"error_path\":\t\"{path}\"}"`],
      [String.raw`"{\"error_path\":\n  \"/srv/x.conf: failed family photos.zip\"}"`, String.raw`"{\"error_path\":\n  \"{path}\"}"`],
    ]);
    // A field named for a message has no rule of its own (HB-2019): the same message reads the same quoted, unquoted or escaped.
    const kept = '{path}: permission denied while saving backup.tar';
    table([
      [String.raw`{"message":"\/srv\/x.conf: permission denied while saving backup.tar"}`, `{"message":"${kept}"}`],
      ['message=/srv/x.conf: permission denied while saving backup.tar', `message=${kept}`],
      [String.raw`{\"message\":\"/srv/x.conf: permission denied while saving backup.tar\"}`, String.raw`{\"message\":\"` + kept + String.raw`\"}`],
    ]);
  });
  it('a path field\'s quoted value is read to its matching quote, an apostrophe or the other quote inside it too, and masked whole, a file URL in any case', () => {
    table([
      [`{"error_path":"/srv/Team's autumn collection"}`, '{"error_path":"{path}"}'],
      [String.raw`{\"error_path\":\"/srv/Team's autumn collection\"}`, String.raw`{\"error_path\":\"{path}\"}`],
      [`path: '/srv/Team"s autumn collection'`, `path: '{path}'`], [`path: '/srv/Team''s autumn collection'`, `path: '{path}'`],
      [String.raw`{"path":"/srv/a \"Quincy\" club"}`, '{"path":"{path}"}'], ['dir: `~/Team\'s autumn collection`', 'dir: `~/{path}`'],
      ['dir: `/srv/Team\'s autumn collection`', 'dir: `{path}`'],
      // Escaped JSON a level down and two: the closing quote is the one with as many backslashes as the opening one.
      [String.raw`{\\\"error_path\\\":\\\"/srv/Team's autumn collection\\\"}`, String.raw`{\\\"error_path\\\":\\\"{path}\\\"}`],
      [`{${'\\'.repeat(7)}"error_path${'\\'.repeat(7)}":${'\\'.repeat(7)}"/srv/Team's autumn collection${'\\'.repeat(7)}"}`, `{${'\\'.repeat(7)}"error_path${'\\'.repeat(7)}":${'\\'.repeat(7)}"{path}${'\\'.repeat(7)}"}`],
      ['{"path":"FILE:///C:/Quincy art club"}', '{"path":"file://{path}"}'], ['{"path":"file:///srv/Quincy art club"}', '{"path":"file://{path}"}'],
      // Written back as the string was, its slashes escaped.
      ['{"path":"smb://nas/Quincy art club"}', '{"path":"smb://{path}"}'], [String.raw`{"path":"file:\/\/\/C:\/Quincy art club"}`, String.raw`{"path":"file:\/\/{path}"}`],
      // What follows the closing quote is read as before.
      [`{"path":"/srv/Team's x", "note":"see /srv/Roe Family/y.pdf"}`, '{"path":"{path}", "note":"see {path}"}'],
    ]);
    stays(['{"path":"file:///usr/lib/x.so"}', '{"path":"/usr/lib/x.so"}', '{"path":"/v1/hosts"}', `{"path":"/login"}`, `{"path":"it's /srv"}`]);
    // A scheme's URL at those levels: masked whole. (What follows the mask loses its backslashes, as on main.)
    for (const n of [3, 7]) {
      const b = '\\'.repeat(n);
      for (const [url, mask] of [['FILE:///C:/Quincy art club', 'file://{path}'], ['smb://nas/Quincy art club', 'smb://{path}']]) {
        const out = redactForPublic(`{${b}"path${b}":${b}"${url}${b}"}`, {});
        expect(out, url).toContain(mask);
        expect(out, url).not.toMatch(/Quincy|art|club/);
      }
    }
  });
  it('a word with many escaped separators is one path, masked whole however long', () => {
    for (const n of [10, 100, 400]) {
      table([[`ls /srv/a${'\\;b'.repeat(n)}/c`, 'ls {path}'], [`ls /srv/a${'\\;b'.repeat(n)}.pdf`, 'ls {path}'], [`ls /a\\;${'b\\ '.repeat(n)}c/d`, 'ls {path}']]);
    }
  });
  it('two paths joined by punctuation with no space, the second a drive or a scheme\'s URL, are each masked whole', () => {
    table([
      ['paths=file:/C:/a,smb://nas/Rivergate', 'paths=file://{path},smb://{path}'], ['/srv/x,C:/Rivergate', '{path},{path}'],
      ['/srv/x)C:/Rivergate', '{path}){path}'], ["/srv/x',C:/Rivergate", "{path}',{path}"], ['/srv/x]smb://nas/Rivergate', '{path}]smb://{path}'],
      ['/srv/x}C:/Rivergate', '{path}}{path}'], ['/srv/x&C:/Rivergate', '{path}&{path}'], ['/srv/x+C:/Rivergate', '{path}+{path}'],
      ['/srv/x=smb://nas/Rivergate', '{path}=smb://{path}'], ['C:\\a,D:\\Rivergate', '{path},{path}'], ['see (/srv/x)C:/Rivergate', 'see ({path}){path}'],
      ['/srv/x,file:/C:/Rivergate', '{path},file://{path}'], ['/srv/x,SMB://nas/Rivergate', '{path},SMB://{path}'],
      // A first path kept alone but not with the joiner and the lead main read on to: masked, as main masked it.
      ['/tmp/x,C:/Rivergate', '{path},{path}'], ['/tmp/x)FILE:///C:/Rivergate', '{path})file://{path}'],
    ]);
    // One main kept on to that colon stays.
    table([['/usr/lib/libx.so,smb://nas/Rivergate', '/usr/lib/libx.so,smb://{path}']]);
    // An apostrophe joins nothing: between quotes it would part what is read as one quoted path, masked to its end.
    table([
      [`"/usr/lib/x.so'C:/Users/rose/tax returns"`, '"/usr/lib/{path}"'], [`"/usr/lib/x.so'smb://nas/quillon/x fernsby"`, '"/usr/lib/{path}"'],
      [`{"msg":"/usr/lib/x.so'C:/quillon/x fernsby"}`, '{"msg":"/usr/lib/{path}"}'],
    ]);
  });
});

describe('each scan stays linear (HB-1997, HB-1998, HB-2004)', () => {
  const make = (unit: string) => (n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  const scales = (f: (n: number) => unknown, small: number) => {
    const a = cpuMs(() => f(small)), b = cpuMs(() => f(4 * small));
    // Four times the text, about four times the CPU: never sixteen.
    expect(b).toBeLessThan(8 * Math.max(a, 2) + 20);
  };
  it('the draft edit\'s cut walks back over a long word once, whether the cut is at a space or deep in a word', () => {
    // A space at the cut: the pattern main used (/\S*$/) started again at every character of the word before it.
    scales((n) => boundInput(`${'x'.repeat(n - 1)} and more`, n), 15_000);
    // The cut deep in a word: the walk back goes over n - 2 characters, once.
    expect(boundInput(`a ${'x'.repeat(2 * 15_000)}`, 15_000)).toBe('a ');
    scales((n) => boundInput(`a ${'x'.repeat(2 * n)}`, n), 15_000);
    expect(boundInput('plum pie tart', 7)).toBe('plum ');
    expect(boundInput('plum pie tart', 9)).toBe('plum pie ');
    expect(boundInput('plum pie', 20)).toBe('plum pie');
  });
  const c = { home: '/home/pat', user: 'will', users: ['max'], people: ['Rose Brown', 'Will Page'] };
  // Each family's output first, then its cost: a family the masking does not read as meant would time nothing.
  // Each: the measured text, a sample, the sample masked, and what the measured text's masked start and end hold, when
  // it is not the sample's mask.
  const families: Record<string, [(n: number) => string, string, string, ([string, string] | null)?]> = {
    'UNC paths stuck to options': [make('-I\\\\a\\bc '), '-I\\\\a\\bc ', '-I{path} '],
    'file URL drives': [make('file:///C:/a '), 'file:///C:/a ', 'file://{path} '],
    'file URL drive roots': [make('file:///C:/ '), 'file:///C:/ ', 'file://{path} '],
    'escaped separators': [make('/a\\;b'), '/a\\;b/c', '{path}'],
    'escaped separators before a folder': [make('/a\\;b/'), '/a\\;b/', '{path}'],
    // One word of escaped separators however long, with a separator at its end: one path, masked whole (HB-2024).
    'escaped separators in a word': [(n) => `/a${make('\\;b')(n)}/c`, '/a\\;b\\;b/c', '{path}'],
    'escaped spaces after an escaped separator': [(n) => `/a\\;${make('b\\ ')(n)}c/d`, '/a\\;b\\ c/d', '{path}'],
    'escaped separators before a file\'s end': [(n) => `/s/a${make('\\;b')(n)}.pdf`, '/s/a\\;b\\;b.pdf', '{path}'],
    'runs of backslashes': [(n) => `/a/b${make('\\\\\\;')(n)}`, '/a/b\\\\\\;c/d', '{path}', ['{path}', '\\\\\\;']],
    'name fields': [make('surname=BROWN '), 'surname=BROWN ', 'surname={name} '],
    'quoted messages': [make('"/a/b.c: failed d.e" '), '"/a/b.c: failed d.e" ', '"{path}: failed d.e" '],
    'colons in a quoted path': [(n) => `"/a/${make('b.c: x ')(n)}"`, '"/a/b.c: x "', '"{path}"'],
    'path fields': [make('{"path":"/a/b.c: is a directory"} '), '{"path":"/a/b.c: is a directory"} ', '{"path":"{path}"} '],
    'articles in a message': [make('"/a/b.c: is a d.e" '), '"/a/b.c: is a d.e" ', '"{path}" '],
    'trailing stars': [make('/a/b* '), '/a/b* ', '{path}* '],
    'extension globs': [make('/a/b.* '), '/a/b.* ', '{path}.* '],
    'globs after a file\'s name': [make('/tmp/a.pdf* '), '/tmp/a.pdf* ', '{path}* '],
    'escaped separators before a drive': [make('/a/b\\;C:/d '), '/a/b\\;C:/d ', '{path};{path} '],
    'escaped separators before a drive\'s colon later': [make('/a/b\\;c,C:/d '), '/a/b\\;c,C:/d ', '{path};c,{path} '],
    'escaped-slash paths before an escaped separator': [make('\\/a\\/b \\;c/d '), '\\/a\\/b \\;c/d ', '{path} \\;c/d '],
    'long quoted messages': [(n) => `"/a/b.c: failed ${make('d ')(n)}E/f"`, '"/a/b.c: failed d d E/f"', '"{path}"'],
    'long quoted messages, all prose': [(n) => `"/a/b.c: failed ${make('d ')(n)}e"`, '"/a/b.c: failed d e"', '"{path}: failed d e"', ['{path}', 'd d e"']],
    'stars': [make('/a*'), '/a/b*/c', '{path}'],
    // One long word each: a run of stops before a letter, after a file's name and a colon, quoted and not, and as a
    // credential's value.
    'a long word of stops in a message': [(n) => `/a/b.c: no a${'.'.repeat(n)}x`, '/a/b.c: no such file', '{path}: no such file', ['{path}: no a..', '...x']],
    'a long word of stops in a quoted message': [(n) => `"/a/b.c: no a${'.'.repeat(n)}x"`, '"/a/b.c: no such file"', '"{path}: no such file"'],
    'a long word of stops as a first word': [(n) => `/a/b.c: a${'.'.repeat(n)}x`, '/a/b.c: failed', '{path}: failed', ['{path}: a..', '...x']],
    'a long credential value of stops': [(n) => `token: /a/b${'.'.repeat(n)}x failed`, 'token: /a/b.c failed', 'token: *** failed'],
    // HB-2019, HB-2021.
    'quoted name fields': [make('displayName="BROWN, ROSE" '), 'displayName="BROWN, ROSE" ', 'displayName="{name}, {name}" '],
    'escaped quotes in quoted name fields': [make('displayName="BROWN \\"x\\", ROSE" '), 'displayName="BROWN \\"x\\", ROSE" ', 'displayName="{name} \\"x\\", {name}" '],
    'a long quoted name field of escaped quotes': [(n) => `displayName="BROWN ${make('\\" ')(n)}ROSE"`, 'displayName="BROWN \\" \\" ROSE"', 'displayName="{name} \\" \\" {name}"'],
    'doubled quotes in quoted name fields': [make("displayName: 'O''BROWN, ROSE' "), "displayName: 'O''BROWN, ROSE' ", "displayName: 'O''{name}, {name}' "],
    'a long quoted name field of doubled quotes': [(n) => `displayName: 'BROWN ${make("'' ")(n)}ROSE'`, "displayName: 'BROWN '' '' ROSE'", "displayName: '{name} '' '' {name}'"],
    'unclosed quoted name fields': [make('displayName="BROWN '), 'displayName="BROWN ', 'displayName="{name} '],
    'unquoted name fields before an assignment': [make('surname=BROWN status=WILL '), 'surname=BROWN status=WILL ', 'surname={name} status=WILL '],
    'assignments at a name field\'s start': [make('surname= status=WILL '), 'surname= status=WILL ', 'surname= status=WILL ', ['surname= status=WILL ', 'surname= status=WILL ']],
    'a long name field of assignments': [(n) => `surname=BROWN ${make('a=b ')(n)}`, 'surname=BROWN a=b a=b ', 'surname={name} a=b a=b ', ['surname={name} a=b', 'a=b a=b ']],
    // Past 200 characters the field is read no further, as main read it.
    'a long name field of name parts written as keys': [(n) => `surname=BROWN ${make('ROSE: ')(n)}`, 'surname=BROWN ROSE: ROSE: ', 'surname={name} {name}: {name}: ', ['surname={name} {name}: {name}:', 'ROSE: ROSE: ']],
    'spaces in an unquoted name field': [(n) => make('surname=BROWN' + ' '.repeat(190) + 'x=y ')(n), `surname=BROWN${' '.repeat(190)}x=y `, `surname={name}${' '.repeat(190)}x=y `],
    'two-word field names after spaces': [make('surname=BROWN given\t\tname: ROSE '), 'surname=BROWN given\t\tname: ROSE ', 'surname={name} given\t\tname: {name} '],
    'YAML name fields': [make('displayName: BROWN, ROSE\n'), 'displayName: BROWN, ROSE\n', 'displayName: {name}, {name}\n'],
    'URLs in a name field': [make('surname=BROWN https://example.org/WILL '), 'surname=BROWN https://example.org/WILL ', 'surname={name} https://example.org/{name} '],
    'file URLs in capitals': [make('File:///C:/a '), 'File:///C:/a ', 'file://{path} '],
    'file URLs with a host before a drive': [make('FILE://localhost/C:/a '), 'FILE://localhost/C:/a ', 'file://{path} '],
    'a long file URL host': [(n) => `file://${'h'.repeat(n)}/C:/a`, 'file://hh/C:/a', 'file://{path}'],
    'schemes in capitals': [make('SMB://a/b '), 'SMB://a/b ', 'SMB://{path} '],
    // HB-2024.
    'escaped JSON name fields': [make('{\\"displayName\\":\\"BROWN, ROSE\\"} '), '{\\"displayName\\":\\"BROWN, ROSE\\"} ', '{\\"displayName\\":\\"{name}, {name}\\"} '],
    'unclosed escaped name fields': [make('displayName=\\"BROWN '), 'displayName=\\"BROWN ', 'displayName=\\"{name} '],
    'YAML block name fields': [make('displayName: |\n  BROWN, ROSE\n'), 'displayName: |\n  BROWN, ROSE\n', 'displayName: |\n  {name}, {name}\n'],
    'a long YAML block name field': [(n) => `displayName: |\n${make('  ROSE\n')(n)}`, 'displayName: |\n  ROSE\n  ROSE\n', 'displayName: |\n  {name}\n  {name}\n', ['{name}', 'ROSE']],
    'name keys with nothing under them': [make('displayName:\n'), 'displayName:\n', 'displayName:\n', ['displayName:', 'displayName:']],
    // One long line of keys whose rest is a comment: each reads 256 characters of it at most, and its line's start once.
    'name keys in one long comment line': [make('surname: # x: surname: # ROSE: '), 'surname: # x: surname: # ROSE: ', 'surname: # x: surname: # {name}: '],
    'name fields in one long comment line': [make('displayName: # status=WILL '), 'displayName: # status=WILL ', 'displayName: # status=WILL ', null],
    // Any program in an agent's container can write these to the log a report carries (HB-2163).
    'a value of backticks that ends in something else': [(n) => `password=${'`'.repeat(n)}x`, 'password=```x', 'password=***', null],
    'addresses whose bracket never closes': [make('ssh://['), 'ssh://[ssh://[', 'ssh://[ssh://[', null],
    'escaped folders in a run that ends as a regex does': [(n) => `${make('Smith \\/')(n)}/mnt/`, 'Smith \\/Smith \\//mnt/', 'Smith \\/Smith \\//mnt/', null],
    'path fields with an apostrophe': [make('{"path":"/a/b\'s c"} '), '{"path":"/a/b\'s c"} ', '{"path":"{path}"} '],
    'path fields across spaces': [make('"path":     "/a/b c: failed d.e" '), '"path":     "/a/b c: failed d.e" ', '"path":     "{path}" '],
    'escaped path fields': [make('{"path":"\\/a\\/b: failed c.d"} '), '{"path":"\\/a\\/b: failed c.d"} ', '{"path":"{path}"} '],
    // With no closing quote on the line, left to the other rules: each value read to its line's end, once.
    'unclosed path fields': [make('path: "/a/b c\n'), 'path: "/a/b c\n', 'path: "{path} c\n'],
    'unclosed escaped path fields of each level': [make('path:\\"/a/b c\npath:\\\\\\"/a/b c\n'), 'path:\\"/a/b c\npath:\\\\\\"/a/b c\n', 'path:\\"{path} c\npath:\\\\\\"{path} c\n'],
    'a long unclosed path field': [(n) => `path: "/a/b ${make('c ')(n)}`, 'path: "/a/b c c ', 'path: "{path} c c ', ['{path}', 'c c ']],
    'a long path field': [(n) => `{"path":"/a/${make("b'c ")(n)}"}`, '{"path":"/a/b\'c b\'c "}', '{"path":"{path}"}'],
    'a path field\'s key across a long run of spaces and newlines': [(n) => `"path":${make(' \n')(n)}"/a/b'c d"`, '"path": \n "/a/b\'c d"', '"path": \n "{path}"', ['"path":', '{path}']],
    'joined paths': [make('/a/b,C:/d '), '/a/b,C:/d ', '{path},{path} '],
    'joined scheme URLs': [make('/a/b)smb://c/d '), '/a/b)smb://c/d ', '{path})smb://{path} '],
  };
  // The mask a family's sample is masked with, and so the measured text near its start and its end (review point 15):
  // a scan that gave up on a long text would time nothing.
  const marker = (masked: string) => /\{[a-z-]+\}|\*\*\*/.exec(masked)![0];
  for (const [name, [text, sample, masked, ends]] of Object.entries(families)) {
    it(`${name}: masked as meant, near the start and the end of what is measured, and 60,000 characters cost at most about four times 15,000`, () => {
      expect(redactForPublic(sample, c)).toBe(masked);
      if (ends !== null) {
        const out = redactForPublic(text(60_000), c), [head, tail] = ends ?? [marker(masked), marker(masked)];
        expect(out.slice(0, 400), name).toContain(head);
        expect(out.slice(-400), name).toContain(tail);
      }
      scales((n) => redactForPublic(text(n), c), 15_000);
    });
  }
});

describe('what a mask passes over is judged as before (HB-2163)', () => {
  const c = { home: '/home/pat', user: 'will' };
  it.each([
    ['an address in brackets', 'over ssh://[fe80::1%en0]:22/srv/x now', 'over ssh://{host}:22{path} now'],
    ['the backticks of inline code', 'set `password=plum7tart` and `token: abc9def8```', 'set `password=***` and `token: ***```'],
    ['a home folder inside a run that ends as a regex does', 'x \\/a \\/b?path=~/Smith Family/x.pdf', 'x \\/a \\/b?path=~/{path}'],
    ['an escaped folder after such a run', 'rm \\/a \\/b\\d then "\\/srv\\/Roe\\/x.pdf"', 'rm \\/a \\/b\\d then "{path}"'],
  ])('%s', (_what, text, masked) => {
    expect(redactForPublic(text, c)).toBe(masked);
  });
});

describe('what a report keeps of a text too long for it (HB-2164)', () => {
  const told = { title: 'It stopped', whatHappened: 'Nothing came back.', by: 'person' as const };
  const about = (logs: string) => buildReport(told, { ...facts, doctor: undefined, failures: undefined, agent: { name: 'Recipe Box', state: 'FAILED', logs } }, ctx).body;
  const failed = (...details: string[]) => buildReport(told, { ...facts, doctor: undefined, agent: undefined, failures: details.map((detail) => ({ at: '2026-10-06T10:00:00Z', event: 'rebuild.failed', detail })) }, ctx).body;
  const line = (i: number) => `2026-12-27T10:00:${String(i).padStart(2, '0')}.114-05:00 [model-fetch] response provider=anthropic model=claude-sonnet-5 status=200 elapsedMs=${1000 + i} contentType=text/event-stream`;
  const fault = '2026-12-27T10:01:00.114-05:00 [gateway] uncaught exception: SQLITE_CORRUPT: database disk image is malformed';

  it('the newest lines of an agent\'s log, where the fault is, and how many older ones are not there', () => {
    const lines = [...Array.from({ length: 59 }, (_, i) => line(i)), fault], body = about(lines.join('\n'));
    const kept = lines.filter((l) => body.includes(l));
    expect(kept).toEqual(lines.slice(-kept.length));
    expect(kept.length).toBeGreaterThan(30);
    expect(body).toContain(`### Agent log (last lines)\n\n\`\`\`\n(${60 - kept.length} older lines left out)\n${kept[0]}\n`);
    // A log that fits is whole, and says nothing.
    expect(about(lines.slice(-20).join('\n'))).toContain(`\`\`\`\n${lines.slice(-20).join('\n')}\n\`\`\``);
  });

  it('one long line in the log does not push the others out', () => {
    const lines = [...Array.from({ length: 10 }, (_, i) => line(i)), `[tools] ${'a result of many words '.repeat(400)}`, fault], body = about(lines.join('\n'));
    for (const l of [...lines.slice(0, 10), `${lines[10]!.slice(0, 999)}…`, fault]) expect(body).toContain(l);
  });

  it('a password in the log is not left without the line that names it, wherever the cut falls', () => {
    for (let after = 5900; after < 6000; after += 7) {
      const log = ['config read:', 'password: |', '  plum tart', '  and garden pie', ...Array.from({ length: 10 }, (_, i) => `${i} ${'w'.repeat(after / 10 - 3)}`)].join('\n');
      expect(redactForView(about(log), ctx), String(after)).not.toMatch(/plum|garden/);
    }
  });

  it('nor the second line of one in quotes without its first, and what the masks touch elsewhere takes no line with it', () => {
    const at = (after: number, ...rest: string[]) => about([...rest, ...Array.from({ length: 10 }, (_, i) => `${i} ${'w'.repeat(after / 10 - 3)}`)].join('\n'));
    for (let after = 5900; after < 6000; after += 7) {
      expect(redactForView(at(after, 'read:', 'password: "plum tart', 'and garden pie"'), ctx), String(after)).not.toMatch(/plum|garden/);
    }
    // A stack trace longer than what is kept, all of it indented, under a line that has something for the last masks.
    const trace = Array.from({ length: 90 }, (_, i) => `    at step${i} (/app/dist/${'x'.repeat(60)}.js:${i}:1)`);
    const body = about(['Uid=garden;PWD= plum;', 'Error: it stopped', ...trace].join('\n'));
    expect(redactForView(body, ctx)).not.toContain('plum');
    expect(body.split('\n').filter((l) => l.startsWith('    at step')).length).toBeGreaterThan(40);
    expect(body).toContain('at step89 ');
  });

  it('a line too long to show is said in its place, and the newer ones are read without it', () => {
    const body = about(['Uid=garden;PWD= plum;', 'before', `password: "${'plum '.repeat(1300)}`, 'and garden pie"', 'it stopped'].join('\n'));
    expect(redactForView(body, ctx)).not.toMatch(/plum|garden pie/);
    expect(body).toMatch(/older lines? left out\)\n\(a line of \d+ characters left out\)\nit stopped\n/);
  });

  it('both ends of a failure: what was tried, and why docker refused', () => {
    const why = 'Bind for 127.0.0.1:19101 failed: port is already allocated';
    const detail = JSON.stringify({ reason: 'The agent could not start. Try again?', error: `docker start failed: Error response from daemon: ${'driver failed programming external connectivity on the endpoint, '.repeat(9)}${why}` });
    const shown = failed(detail).split('\n').find((l) => l.includes('rebuild.failed'))!;
    expect(shown).toContain('The agent could not start. Try again?","error":"docker start failed');
    expect(shown).toContain('port is already allocated"}');
    expect(shown.length).toBeLessThan(450);
  });

  it('no more of it than the last masks can read: a password whose closing quote the cut took stays masked', () => {
    for (let before = 100; before < 400; before += 9) {
      const detail = JSON.stringify({ error: `${'w '.repeat(before / 2)}docker run --password "plum pie" --name garden ${'x '.repeat(150)}` });
      expect(redactForView(failed(detail), ctx), String(before)).not.toMatch(/plum|pie/);
    }
    // The same cut, in a title.
    for (let before = 60; before < 120; before += 5) {
      const title = `${'w '.repeat(before / 2)}{"cmd":"run --password \\"plum pie\\" now"} ${'x '.repeat(60)}`;
      expect(redactForView(buildReport({ ...told, title }, facts, ctx).title, ctx), String(before)).not.toMatch(/plum|pie/);
    }
  });

  it('how many more failures there were', () => {
    const three = { ...facts, failures: [1, 2, 3].map((n) => ({ at: '2026-10-06T10:00:00Z', event: 'rebuild.failed', detail: `{"error":"try ${n}"}` })) };
    expect(buildReport(told, { ...three, moreFailures: 4 }, ctx).body).toContain('{"error":"try 3"}\n(4 more left out)\n```');
    expect(buildReport(told, three, ctx).body).not.toContain('left out');
  });
});

describe('newestLines: a log held to a size before it is masked (HB-2007)', () => {
  it('keeps the newest whole lines, and says how many older ones it left out', () => {
    expect(newestLines('one\ntwo\nthree', 100)).toBe('one\ntwo\nthree');
    expect(newestLines('one\ntwo\nthree', 9)).toBe('(1 older line left out)\ntwo\nthree');
    expect(newestLines('one\ntwo\nthree', 8)).toBe('(2 older lines left out)\nthree');
    expect(newestLines('', 5)).toBe('');
  });
  it('leaves a line that is longer than all of it out whole, never cut, and the lines around it stay', () => {
    expect(newestLines(`one\n${'x'.repeat(41)}\nthree`, 40)).toBe('(1 older line left out)\n(a line of 41 characters left out)\nthree');
    expect(newestLines('x'.repeat(41), 40)).toBe('(a line of 41 characters left out)');
    expect(newestLines('x'.repeat(40), 40)).toBe('x'.repeat(40));
  });
  it('a value goes with the line that names it: what is indented under a line left out is left out too', () => {
    const log = ['password: |', '  plum tart', '', '  and pie', 'the gateway is ready', '  as before'];
    // Wherever the cut falls in the block, none of it is there for the masks to pass over.
    for (const max of [32, 43, 44, 55, 66]) expect(newestLines(log.join('\n'), max), String(max)).toBe('(4 older lines left out)\nthe gateway is ready\n  as before');
    expect(newestLines(log.join('\n'), 67)).toBe(log.join('\n'));
    expect(newestLines(log.join('\n'), 31)).toBe('(6 older lines left out)');
    expect(newestLines([`secret: ${'x'.repeat(60)} |`, '  plum tart', 'ready'].join('\n'), 60)).toBe('(1 older line left out)\n(a line of 70 characters left out)\nready');
    // Lines all indented alike are under none of the others.
    expect(newestLines('  one\n  two\n  three', 13)).toBe('(1 older line left out)\n  two\n  three');
  });
  it('cut again, it adds the two counts', () => {
    const once = newestLines('one\ntwo\nthree\nfour', 14);
    expect(once).toBe('(1 older line left out)\ntwo\nthree\nfour');
    expect(newestLines(once, 10)).toBe('(2 older lines left out)\nthree\nfour');
    expect(newestLines(once, 100)).toBe(once);
  });
});

describe('the masks and GitHub markdown (HB-0405)', () => {
  it('a mask outside a code fence is not shaped like an HTML tag, which GitHub would drop', () => {
    const r = buildReport({ title: 'Fails on kitchen-box', whatHappened: 'open /srv/a/b failed for sam@example.org at 203.0.113.7 on old-nas.local', by: 'person' },
      { version: 'v1.0.0', install: 'git checkout', platform: 'linux-x64', node: 'v22' }, ctx);
    expect(r.title).toBe('Fails on {host}');
    expect(r.body).toContain('open {path} failed for {email} at {ip} on {host}');
    // The report's own first-line comment cut by position, not a tag regexp (CodeQL
    // js/bad-tag-filter, HB-0620); a `<!--` anywhere else stays and is judged.
    const head = r.body.startsWith('<!--') ? r.body.indexOf('-->') : -1;
    const prose = (head < 0 ? r.body : r.body.slice(head + 3)).replace(/<\/?sub>/g, '');
    expect(prose).not.toMatch(/<[a-z-]+>/);
  });
  it('a draft kept with the old masks moves to the new ones as it leaves', () => {
    expect(redactForPublic('open <path> for <user>@<host> at <private-ip>, ~/<path>', ctx)).toBe('open {path} for {user}@{host} at {private-ip}, ~/{path}');
  });
});

describe('issueUrl', () => {
  it('a short report goes whole into the link, with the label', () => {
    const { url, trimmed } = issueUrl('T', 'short body');
    expect(trimmed).toBe(false);
    expect(url).toBe('https://github.com/hatchabot/hatchabot/issues/new?labels=field-report&title=T&body=short%20body');
  });

  it('a long one is cut to fit, bulky sections first, and asks for the file', () => {
    const r = buildReport({ title: 'x', whatHappened: 'what', diagnosis: 'why', by: 'agent' }, { ...facts, agent: { ...facts.agent!, logs: 'log line\n'.repeat(2000) } }, ctx);
    const { url, trimmed } = issueUrl(r.title, r.body, { file: 'hatchabot-report-a.md', max: 7500 });
    expect(trimmed).toBe(true);
    expect(url.length).toBeLessThanOrEqual(7500);
    const body = decodeURIComponent(url.split('&body=')[1]!);
    expect(body).toContain('### Agent log (last lines) — in the attached file');
    expect(body).toContain('### Diagnosis');
    expect(body).toContain('hatchabot-report-a.md');
  });

  it('a cut that falls inside an emoji still makes a link (#159)', () => {
    // The title's clip at 120 units lands between the halves of a pair.
    const words = 'ab '.repeat(39) + 'a'; // 118 units
    const r = buildReport({ title: words + '🙂🙂', whatHappened: '🙂'.repeat(3000), by: 'person' }, { version: 'v1.0.0', install: 'git checkout', platform: 'linux-x64', node: 'v22' }, ctx);
    expect(r.title).toBe(words + '…');
    // Every shrink step of a body of emoji, an odd number of units long.
    for (const extra of ['', 'a']) {
      const { url, trimmed } = issueUrl(r.title, extra + r.body, { max: 3000 });
      expect(trimmed).toBe(true);
      expect(decodeURIComponent(url.split('&body=')[1]!)).toContain('🙂');
    }
    // A lone half pasted in is shown as a replacement character, not an error.
    expect(decodeURIComponent(issueUrl('T', 'broken \uD83D here').url.split('&body=')[1]!)).toBe('broken � here');
  });
});

/**
 * A search's time limit in the tests that are not about it. The product's (SEARCH_LIMITS.ms, 3 s) stops a search
 * that runs away, and fired on a loaded CI runner on a search of this repository whose worker was still starting
 * (HB-1631): these check what a search finds, not how fast. The limit's own tests give theirs, and move a faked clock.
 */
const ROOMY = { ms: 25_000 };

describe('the installed source, read-only', () => {
  it('refuses the install\'s own state and anything outside', () => {
    for (const p of ['.env', 'data/hatchabot.sqlite', 'node_modules/x/index.js', '.git/config', '../etc/passwd', '/etc/passwd', 'src/../.env', '']) {
      expect(() => sourcePath(process.cwd(), p), p).toThrow();
    }
    expect(sourcePath(process.cwd(), 'src/api/routes.ts')).toMatch(/src\/api\/routes\.ts$/);
  });

  it('reads with line numbers, at most 400 lines; a folder lists its files', () => {
    const r = readSource(process.cwd(), 'src/orchestrator/diagnostics/problemReport.ts', 1, 5000);
    expect(r.to - r.from).toBe(399 < r.lines ? 399 : r.lines - 1);
    expect(r.text.split('\n')[0]).toMatch(/^1\t/);
    expect(readSource(process.cwd(), 'docs').text).toContain('field-reports.md');
    expect(() => readSource(process.cwd(), 'docs/no-such-file.md')).toThrow(/No file/);
  });

  it('the knowledge pack comes first and is never crowded out by code (a broad "400" missed the playbook, 2026-10-07)', async () => {
    // The playbook: its index, docs/troubleshooting.md, and the area files it names (HB-1632).
    const inPlaybook = (path: string) => path === 'docs/troubleshooting.md' || path.startsWith('docs/troubleshooting/');
    const hit = await searchSource(process.cwd(), '400', undefined, 40, 15, ROOMY);
    expect(inPlaybook(hit.matches[0]!.path)).toBe(true);
    // The entries whose title has "400" come first (HB-1632): which file holds them, and where, decides nothing.
    const entries = hit.matches.filter((m) => inPlaybook(m.path)).map((m) => m.entry ?? '');
    expect(entries.some((e) => /^Every message fails with "LLM request failed/.test(e))).toBe(true);
    expect(entries.slice(0, 6).every((e) => e.includes('400'))).toBe(true);
    expect(hit.matches.filter((m) => !inPlaybook(m.path) && !m.path.startsWith('docs/architecture-map')).length).toBeLessThanOrEqual(40);
  });

  it('a draft that quotes a known error names the playbook entry (the real draft, 2026-10-07)', () => {
    const real = "HTTP 400 'request format rejected' on every request when model = claude-opus-5-5\n### What happened\nWhen the chat was switched to claude-opus-5-5, every message failed with 'LLM request failed (request format rejected, HTTP 400).'";
    expect(knownProblems(process.cwd(), real).map((k) => k.title)[0]).toMatch(/request format rejected, HTTP 400/);
    expect(knownProblems(process.cwd(), 'The garden agent planted tomatoes in "the wrong raised bed again" today.')).toEqual([]);
  });

  it('a long run of dots or commas in a draft takes time in step with it, on each GET (release review C of wave 11)', () => {
    // The end's punctuation was trimmed by a pattern tried from each character of the run, read to its end each time.
    knownProblems(process.cwd(), 'warm the cache');
    for (const u of ['.', '. ', ',;', ': ']) {
      const draft = (n: number) => `It stopped ${u.repeat(n / u.length)}x`;
      let a = Infinity, b = Infinity;
      for (let round = 0; round < 3 && !(b < 8 * Math.max(a, 1) + 10); round++) {
        a = Math.min(a, cpuMs(() => knownProblems(process.cwd(), draft(4000))));
        b = Math.min(b, cpuMs(() => knownProblems(process.cwd(), draft(16_000))));
      }
      expect(b, JSON.stringify(u)).toBeLessThan(8 * Math.max(a, 1) + 10);
    }
  });

  it('searches the code and docs, capped', async () => {
    const hit = await searchSource(process.cwd(), 'export function redactForPublic', undefined, 40, 15, ROOMY);
    expect(hit.matches.some((m) => m.path === 'src/orchestrator/diagnostics/problemReport.ts')).toBe(true);
    const many = await searchSource(process.cwd(), 'import', 'src', 5, 15, ROOMY);
    expect(many.matches).toHaveLength(5);
    expect(many.more).toBe(true);
    expect((await searchSource(process.cwd(), 'HATCHABOT_SECRET_KEY', 'docs', 40, 15, ROOMY)).matches.every((m) => m.path.startsWith('docs/'))).toBe(true);
  });
});

describe('check_known_problem (matchKnownProblems)', () => {
  // Every entry, wherever the index puts it (docs/troubleshooting/, HB-1632).
  const titles = entryChunks(playbookText(process.cwd())!).map((b) => b.slice(4).split('\n')[0]!.trim());
  // Each entry's line against every entry: entries² comparisons, so it grows with the playbook faster than the playbook does
  // (703 entries took 19–33 s before the index, HB-1099; 1,518 take about 1.3 s of CPU with it). Its allowance is worked out
  // from its own size the same way, 20 µs a comparison, 35 times what it takes, so a loaded machine has room (HB-1226).
  it('every playbook entry is found first from its own symptom line', () => {
    // The entries, not the index's head: read wrong, this would pass on none.
    expect(titles.length).toBeGreaterThan(1000);
    const missed = titles.filter((t) => matchKnownProblems(process.cwd(), t, 'v2.138.0').matches[0]?.title !== t);
    expect(missed).toEqual([]);
  }, Math.max(30_000, Math.ceil(titles.length ** 2 / 50)));
  it('the incident the Hatchabot agent got wrong is found from how it was described (2026-10-07), with the whole entry', () => {
    const r = matchKnownProblems(process.cwd(), "taxkit QA: every message failed with 'LLM request failed (request format rejected, HTTP 400)' when the chat was switched to Claude Opus 5.5", 'v2.138.0');
    expect(r.matches[0]!.title).toMatch(/request format rejected, HTTP 400/);
    expect(r.matches[0]!.text).toMatch(/\*\*Check:\*\*[\s\S]*\*\*Cause:\*\*[\s\S]*\*\*Fix:\*\*/);
  });
  it('says nothing rather than something wrong', () => {
    for (const q of ['how do I invite my partner to an agent', 'the agent is slow to answer', 'can I rename an agent', 'my agent gives wrong answers about recipes']) {
      expect(matchKnownProblems(process.cwd(), q, 'v2.138.0').matches, q).toEqual([]);
    }
  });
  it('a long symptom is looked up, not compared with every entry phrase by phrase (HB-1099)', () => {
    // Invented words: a 4000-character error extract with many different runs of three.
    const vocab = 'agent runner container gateway restart backup volume restore token source failed error could not start the bot chat docker image build owner page check timeout refused host disk memory'.split(' ');
    const words: string[] = [];
    for (let i = 0; words.join(' ').length < 4000; i++) words.push(`${vocab[(i * 7) % vocab.length]}${i % 3 ? '' : i}`);
    const symptom = words.join(' ').slice(0, 4000);
    matchKnownProblems(process.cwd(), symptom, 'v2.138.0'); // the playbook read and indexed
    const includes = String.prototype.includes;
    let scans = 0;
    String.prototype.includes = function (this: string, ...args: Parameters<typeof includes>) { scans++; return includes.apply(this, args); };
    try {
      matchKnownProblems(process.cwd(), symptom, 'v2.138.0');
    } finally {
      String.prototype.includes = includes;
    }
    // Each run of three against each entry was over 600,000 scans of the entries' text.
    expect(scans).toBeLessThan(titles.length * 5);
  });

  it('reads the playbook again when it changes (HB-1099)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-playbook-'));
    try {
      mkdirSync(join(dir, 'docs'));
      const entry = (title: string, words: string) => `### ${title}\n\n- **Symptom:** ${words}\n- **Fixed in:** v2.150.0\n\n`;
      writeFileSync(join(dir, 'docs', 'troubleshooting.md'), `# Playbook\n\n${entry('The kettle timer says "steam valve stuck open"', 'the kettle timer stops')}`);
      expect(matchKnownProblems(dir, 'it said "steam valve stuck open" this morning', 'v2.140.0').matches.map((m) => m.title)).toEqual(['The kettle timer says "steam valve stuck open"']);
      writeFileSync(join(dir, 'docs', 'troubleshooting.md'), `# Playbook\n\n${entry('The garden lights say "photocell reading out of range"', 'the garden lights stay on all day')}`);
      expect(matchKnownProblems(dir, 'it said "photocell reading out of range" tonight', 'v2.140.0').matches.map((m) => m.title)).toEqual(['The garden lights say "photocell reading out of range"']);
      expect(matchKnownProblems(dir, 'it said "steam valve stuck open" this morning', 'v2.140.0').matches).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a draft's known problems come from the cached playbook, not a read of it on every GET (HB-1099)", () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-playbook-'));
    try {
      mkdirSync(join(dir, 'docs'));
      const file = join(dir, 'docs', 'troubleshooting.md');
      const entry = (quote: string) => `# Playbook\n\n### The kettle timer says "${quote}"\n\n- **Symptom:** the kettle timer stops\n- **Fixed in:** v2.150.0\n\n`;
      writeFileSync(file, entry('steam valve stuck open'));
      const at = 1_790_000_000; // whole seconds: a time the file can be given back exactly
      utimesSync(file, at, at);
      expect(knownProblems(dir, 'it said "steam valve stuck open" this morning')).toEqual([{ title: 'The kettle timer says "steam valve stuck open"', fixedIn: 'v2.150.0', file: 'docs/troubleshooting.md' }]);
      // The same size and time: the same version of the file, as far as the cache can tell.
      writeFileSync(file, entry('steam valve stuck shut'));
      utimesSync(file, at, at);
      expect(knownProblems(dir, 'it said "steam valve stuck shut" this morning')).toEqual([]);
      // Changed as files change: read again.
      writeFileSync(file, entry('steam valve stuck closed'));
      expect(knownProblems(dir, 'it said "steam valve stuck closed" this morning').map((k) => k.title)).toEqual(['The kettle timer says "steam valve stuck closed"']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compares the release for the original knock failure and the restart during recovery separately', () => {
    const check = (symptom: string, version = 'v2.192.0') => matchKnownProblems(process.cwd(), symptom, version).matches[0];
    expect(check('"Anyone can knock" is on, but new people are turned away')).toMatchObject({ fixedIn: 'v2.191.0', fixedInNewerRelease: false });
    const restart = 'New people cannot knock after a restart during the wait';
    expect(check(restart)).toMatchObject({ fixedIn: 'v2.193.0', fixedInNewerRelease: true });
    expect(check(restart, 'v2.193.0')).toMatchObject({ fixedInNewerRelease: false });
  });

  it('matches the release for an owner describing the runner advice or a restart', () => {
    for (const symptom of [
      "Moving my agent says \"no image on … is built the way …'s base is\". It tells me to build it on the runner, but Settings only builds here.",
      '"Anyone can knock" is on, but new people are turned away. I restarted Hatchabot while the agent was busy.',
    ]) {
      const match = matchKnownProblems(process.cwd(), symptom, 'v2.192.0').matches[0];
      expect(match, symptom).toMatchObject({ fixedIn: 'v2.193.0', fixedInNewerRelease: true });
      if (symptom.includes('runner')) expect(match?.fixCases?.find(c => c.fixedIn === 'v2.193.0')?.description).toContain('the advice for a runner');
      expect(knownProblems(process.cwd(), symptom)[0], symptom).toMatchObject({ fixedIn: 'v2.193.0' });
    }
  });
  it('keeps both comparisons when the playbook describes two fixes in one entry', () => {
    const match = matchKnownProblems(process.cwd(), 'A web chat guest\'s page says "… was not sent: too many requests are waiting for an answer" (or "it has no id", "its id is too long", "got no answer: the agent took too long to answer")', 'v2.175.0').matches[0];
    expect(match?.fixCases).toEqual([
      expect.objectContaining({ fixedIn: 'v2.168.0', fixedInNewerRelease: false }),
      expect.objectContaining({ fixedIn: 'v2.178.0', fixedInNewerRelease: true }),
    ]);
    expect(match?.fixedInNewerRelease).toBeUndefined();
    const draft = knownProblems(process.cwd(), '"got no answer: the agent took too long to answer"').find((entry) => entry.title === match?.title);
    expect(draft).toBeDefined();
    expect(draft?.fixedIn).toBeUndefined();
  });

  it('a fix in a newer release than the one installed says so', () => {
    const stale = matchKnownProblems(process.cwd(), 'A runner agent shows as running although its container stopped or is gone', 'v2.133.0').matches[0]!;
    expect(stale).toMatchObject({ fixedIn: 'v2.134.0', fixedInNewerRelease: true });
    expect(matchKnownProblems(process.cwd(), 'A runner agent shows as running although its container stopped or is gone', 'v2.138.0').matches[0]!.fixedInNewerRelease).toBe(false);
    expect(newerRelease('v2.10.0', 'v2.9.9')).toBe(true);
  });
});

describe('the routes', () => {
  const as = (who: string) => ({ 'x-hatchabot-owner': who });
  async function app() {
    const { store, f, register } = reportWorld();
    store.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    await register({
      channel: { kind: 'telegram', pool: { owns: () => false, availableCount: () => 0 } } as never, reportDoctor: async () => [{ level: 'ok', text: 'Docker 29 (made up)' }],
    });
    return { f, store };
  }

  it('a draft is private to who made it, carries the facts, and only changes when edited', async () => {
    const { f } = await app();
    const r = await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: as('owner-1'), payload: { title: 'Backups stop', whatHappened: 'Nothing since Monday.', by: 'agent', diagnosis: 'x' } });
    expect(r.statusCode, r.body).toBe(200);
    const d = r.json() as { id: string; body: string; issueUrl: string; reviewPath: string; by: string };
    expect(d.by).toBe('agent');
    expect(d.body).toContain('✓ Docker 29 (made up)');
    expect(d.issueUrl).toMatch(/^https:\/\/github\.com\/hatchabot\/hatchabot\/issues\/new\?/);
    expect(d.reviewPath).toBe(`/#report=${d.id}`);
    expect((await f.inject({ method: 'GET', url: `/v1/problem-reports/${d.id}`, headers: as('someone-else') })).statusCode).toBe(404);
    expect((await f.inject({ method: 'GET', url: '/v1/problem-reports', headers: as('someone-else') })).json()).toEqual([]);
    const e = await f.inject({ method: 'PATCH', url: `/v1/problem-reports/${d.id}`, headers: as('owner-1'), payload: { body: 'my own words' } });
    expect((e.json() as { body: string }).body).toBe('my own words');
    expect((await f.inject({ method: 'POST', url: `/v1/problem-reports/${d.id}/sent`, headers: as('owner-1') })).statusCode).toBe(200);
    expect(((await f.inject({ method: 'GET', url: '/v1/problem-reports', headers: as('owner-1') })).json() as Array<{ sentAt?: string; body?: string }>)[0]).toMatchObject({ sentAt: expect.any(String) });
    expect((await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: as('owner-1'), payload: { title: 'x' } })).statusCode).toBe(400);
  });

  it('an edit or a sent mark of a draft deleted between its read and its write answers 404, not a 500 (HB-1738)', async () => {
    const { f, store } = await app();
    const made = async (title: string) => ((await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: as('owner-1'), payload: { title, whatHappened: 'Nothing since Monday.' } })).json() as { id: string }).id;
    const edited = await made('Backups stop');
    const marked = await made('The grocery run was skipped');
    /** The draft deleted (as Delete in another tab would) just as the next write to a draft runs. */
    const goneAtWrite = (id: string) => {
      const db = store.rawDb();
      const prepare = db.prepare.bind(db);
      const hook = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
        const statement = prepare(sql);
        if (sql.includes('UPDATE problem_reports')) {
          const run = statement.run.bind(statement);
          vi.spyOn(statement, 'run').mockImplementationOnce((...args) => {
            hook.mockRestore();
            prepare('DELETE FROM problem_reports WHERE id = ?').run(id);
            return run(...args);
          });
        }
        return statement;
      });
      return hook;
    };
    let hook = goneAtWrite(edited);
    const e = await f.inject({ method: 'PATCH', url: `/v1/problem-reports/${edited}`, headers: as('owner-1'), payload: { body: 'my own words' } });
    hook.mockRestore();
    expect(e.statusCode, e.body).toBe(404);
    expect(e.json()).toEqual({ error: 'Not found' });
    hook = goneAtWrite(marked);
    const s = await f.inject({ method: 'POST', url: `/v1/problem-reports/${marked}/sent`, headers: as('owner-1') });
    hook.mockRestore();
    expect(s.statusCode, s.body).toBe(404);
    expect((await f.inject({ method: 'GET', url: '/v1/problem-reports', headers: as('owner-1') })).json()).toEqual([]);
  });

  it('someone who is not the machine owner gets no doctor', async () => {
    const { f } = await app();
    const d = (await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: as('member-2'), payload: { title: 't', whatHappened: 'w' } })).json() as { body: string };
    expect(d.body).not.toContain('### hatchabot doctor');
  });

  it('GET /v1/known-problems answers with the installed version and the matches', async () => {
    const { f } = await app();
    expect((await f.inject({ method: 'GET', url: '/v1/known-problems?symptom=x', headers: as('owner-1') })).statusCode).toBe(400);
    const r = await f.inject({ method: 'GET', url: '/v1/known-problems?symptom=' + encodeURIComponent('every message fails: "LLM request failed (request format rejected, HTTP 400)"'), headers: as('owner-1') });
    expect(r.statusCode).toBe(200);
    expect(r.json().installed).toMatch(/^v\d+\.\d+\.\d+/);
    expect(r.json().matches[0].title).toMatch(/request format rejected/);
  });

  it('the source routes read the code and refuse .env', async () => {
    const { f } = await app();
    expect((await f.inject({ method: 'GET', url: '/v1/source?path=.env', headers: as('owner-1') })).statusCode).toBe(400);
    const ok = await f.inject({ method: 'GET', url: '/v1/source?path=package.json&from=1&to=3', headers: as('owner-1') });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as { text: string }).text).toContain('"name"');
    const s = await f.inject({ method: 'GET', url: '/v1/source/search?q=field-report&under=docs', headers: as('owner-1') });
    expect((s.json() as { matches: unknown[] }).matches.length).toBeGreaterThan(0);
  });
});

/**
 * Security audit fixes (2026-10-09): private words in a report, a search that
 * cannot hold the server, and links that lead out of the source. All in a
 * temp folder of invented files.
 */
describe('a report masks what the app knows is private', () => {
  it("the agent's name in its log, the prose and the patch, and a short credential", () => {
    const r = buildReport({
      title: 'Garden Notes stops after a restart',
      whatHappened: 'garden-notes went quiet; Meal Planner too. Robin Example saw it on pantry-box.',
      diagnosis: 'Its config has password: rose9 and "apiKey": "seed1".',
      suggestedPatch: '--- a/src/x.ts\n+++ b/src/x.ts\n@@\n-// Garden Notes\n+GARDEN_TOKEN=pl4nt',
      by: 'agent',
    }, { ...facts, agent: { name: 'Garden Notes', state: 'FAILED', logs: '[gateway] Garden Notes ready\nlogin with seedling-42 failed' } },
    { ...ctx, names: ['garden-notes', 'Meal Planner', 'Robin Example'], hosts: ['pantry-box'], secrets: ['seedling-42'] });
    const all = `${r.title}\n${r.body}`;
    for (const s of ['Garden Notes', 'garden-notes', 'Meal Planner', 'Robin Example', 'pantry-box', 'rose9', 'seed1', 'pl4nt', 'seedling-42']) expect(all, s).not.toContain(s);
    expect(r.title).toBe('{name} stops after a restart');
    expect(r.body).toContain('[gateway] {name} ready');
    expect(r.body).toContain('password: ***');
    expect(r.body).toContain('### hatchabot doctor');
  });

  it('a known credential across a clip boundary is masked whole, not cut to a prefix that stays (#210)', () => {
    const c = { ...ctx, secrets: ['seedling-42-compost'] };
    const at = (n: number) => `${'w '.repeat(Math.floor((n - 6) / 2))}`;
    const r = buildReport({
      title: `${at(120)}seedling-42-compost`,
      whatHappened: `${at(4000)}seedling-42-compost and more`,
      diagnosis: `${at(5000)}seedling-42-compost`,
      by: 'person',
    }, { ...facts, failures: [{ at: '2026-10-06T10:00:00Z', event: 'runtime.failed', detail: `${at(200)}seedling-42-compost` }], agent: { name: 'Recipe Box', state: 'FAILED', reason: `${at(300)}seedling-42-compost` } }, c);
    for (const s of ['seedl', 'seedling']) expect(`${r.title}\n${r.body}`, s).not.toContain(s);
    // Input bounded before it can be masked loses the cut word, not keeps half of it.
    expect(boundInput('a b seedling-42-compost', 10)).toBe('a b ');
    expect(boundInput('short', 10)).toBe('short');
  });

  it('a folder outside home is masked whole; one inside home keeps its ~ form', () => {
    expect(redactForPublic('sets in /mnt/pantry-nas/hatchabot/2026-10-20 and /home/pat/hatchabot-backups', { ...ctx, paths: ['/mnt/pantry-nas/hatchabot/', '/home/pat/hatchabot-backups'] }))
      .toBe('sets in {path}/2026-10-20 and ~/hatchabot-backups');
  });

  it('a short backup folder is masked as a whole path only, never inside other paths or routes (regression audit, 2026-10-22)', () => {
    expect(redactForPublic('See docs/backups.md, GET /v1/backups; sets in /backups/2026-10-22 and in /backups.', { ...ctx, paths: ['/backups'] }))
      .toBe('See docs/backups.md, GET /v1/backups; sets in {path}/2026-10-22 and in {path}.');
    expect(redactForPublic('--- a/src/orchestrator/backups.ts\n+++ b/src/orchestrator/backups.ts', { ...ctx, paths: ['/backups'] }))
      .toBe('--- a/src/orchestrator/backups.ts\n+++ b/src/orchestrator/backups.ts');
  });

  it('a second pass changes nothing (the draft is masked again as it leaves)', () => {
    const c = { ...ctx, names: ['Garden Notes'], hosts: ['pantry-box'], secrets: ['seedling-42'] };
    const once = redactForPublic('Garden Notes on pantry-box: TOKEN=pl4nt, seedling-42, /home/pat/x, sam@example.org', c);
    expect(redactForPublic(once, c)).toBe(once);
  });

  it('the manager is not a private name, and ordinary text stays', () => {
    expect(redactForPublic('Hatchabot agent: ok; the garden is fine', { ...ctx, names: ['Hatchabot', 'Hatchabot agent', 'Garden Notes'] })).toBe('Hatchabot agent: ok; the garden is fine');
    // A short name only as written: "To Do" is private, "what to do" is not.
    expect(redactForPublic('To Do failed; not sure what to do', { ...ctx, names: ['To Do'] })).toBe('{name} failed; not sure what to do');
  });
});

describe('the installed source: links and bounds', () => {
  let root: string, app: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'hb-source-'));
    app = join(root, 'app');
    mkdirSync(join(app, 'src'), { recursive: true });
    mkdirSync(join(app, 'docs'), { recursive: true });
    mkdirSync(join(root, 'elsewhere'));
    writeFileSync(join(app, 'docs', 'troubleshooting.md'), '# Playbook\n\n### The garden sync stops\n- **Check:** the sprinkler log\n');
    writeFileSync(join(app, 'docs', 'guide.md'), 'How to plant tulips in the garden.\n');
    writeFileSync(join(app, 'src', 'ok.ts'), 'export const sprinkler = "on"; // foo(bar | baz\n');
    // Against `^(a+)+$`, a line that never ends: 2^60 ways to try. Only terminate() ends its worker (HB-1631 review:
    // 30 a's ended by themselves in about 5 s, inside the wait for the slot, so a stop that ended nothing passed).
    writeFileSync(join(app, 'src', 'slow.ts'), `${'a'.repeat(60)}!\n`);
    writeFileSync(join(app, '.env'), 'GARDEN_SECRET=compost\n');
    writeFileSync(join(root, 'elsewhere', 'notes.md'), 'marigold outside the source\n');
    symlinkSync(join(root, 'elsewhere', 'notes.md'), join(app, 'src', 'out.md'));     // a file outside
    symlinkSync(join(app, '.env'), join(app, 'src', 'env.ts'));                       // the install's own state
    symlinkSync(join(root, 'elsewhere'), join(app, 'src', 'ext'));                    // a folder outside
    symlinkSync(join(app, 'docs'), join(app, 'src', 'alias'));                        // a folder inside the source
    symlinkSync(join(app, 'src'), join(app, 'src', 'loop'));                          // a cycle
    symlinkSync(join(app, 'src', 'self'), join(app, 'src', 'self'));                  // a link to itself
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  /**
   * The workers a test's searches started (searchSource listens on each with once()), and those terminate() was
   * called on: a runaway search is stopped only if its worker is, and one left running by a test that failed is
   * ended when the test ends, not left burning a core (HB-1631 review).
   */
  let listened: MockInstance, terminated: MockInstance;
  const started = () => [...new Set(listened.mock.contexts as Worker[])];
  const stopped = (w: Worker) => (terminated.mock.contexts as Worker[]).includes(w);
  beforeEach(() => {
    listened = vi.spyOn(Worker.prototype, 'once');
    terminated = vi.spyOn(Worker.prototype, 'terminate');
  });
  afterEach(async () => {
    const left = started();
    listened.mockRestore();
    terminated.mockRestore();
    await Promise.all(left.map((w) => w.terminate()));
  });

  it('reads a regular file, and refuses a link whose target is outside the readable set', () => {
    expect(readSource(app, 'src/ok.ts').text).toContain('sprinkler');
    for (const p of ['src/out.md', 'src/env.ts', 'src/ext/notes.md', 'src/self']) expect(() => readSource(app, p), p).toThrow(/Outside the source/);
    // A link to elsewhere in the source is read as what it leads to.
    expect(readSource(app, 'src/alias/guide.md').text).toContain('tulips');
    const listing = readSource(app, 'src').text.split('\n');
    expect(listing).toContain('alias/');
    expect(listing).not.toContain('out.md');
    expect(listing).not.toContain('ext/');
  });

  it('a search never reads past a link out, reads each folder once, and ends on a cycle', async () => {
    expect((await searchSource(app, 'marigold', undefined, 40, 15, ROOMY)).matches).toEqual([]);
    const tulips = await searchSource(app, 'tulips', undefined, 40, 15, ROOMY);
    expect(tulips.matches).toHaveLength(1);
    expect(tulips.matches[0]!.path).toBe('docs/guide.md');
    expect((await searchSource(app, 'compost', undefined, 40, 15, ROOMY)).matches).toEqual([]);
    await expect(searchSource(app, 'x', 'src/ext', 40, 15, ROOMY)).rejects.toThrow(/Outside the source/);
  });

  it('looks for plain text by default; a regular expression only when asked', async () => {
    expect((await searchSource(app, 'FOO(BAR | baz', undefined, 40, 15, ROOMY)).matches.map((m) => m.path)).toEqual(['src/ok.ts']);
    expect((await searchSource(app, 'tulips|sprinkler', undefined, 40, 15, ROOMY)).matches).toEqual([]);
    const both = await searchSource(app, 'tulips|sprinkler', undefined, 40, 15, { ...ROOMY, regex: true });
    expect(both.matches.map((m) => m.path).sort()).toEqual(['docs/guide.md', 'docs/troubleshooting.md', 'src/ok.ts']);
    expect(both.matches.find((m) => m.path === 'docs/troubleshooting.md')?.entry).toBe('The garden sync stops');
    await expect(searchSource(app, 'x'.repeat(301))).rejects.toThrow(/At most 300/);
  });

  it('a runaway expression is stopped at the time limit, and other searches answer meanwhile', async () => {
    // The limit's timer on a faked clock, moved by the test: the stop is at the limit, whatever the machine's load, and
    // the other search answers while the runaway one still runs, however long its worker takes to start (HB-1631).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let over = false;
      const before = process.threadCpuUsage();
      const settled = searchSource(app, '^(a+)+$', 'src', 40, 15, { regex: true, ms: 1500, caller: 'one' })
        .then(() => 'answered', (e: Error) => e.message).finally(() => { over = true; });
      // Its matching is not on this thread: starting it costs the server's thread a few milliseconds of CPU time.
      const spent = process.threadCpuUsage(before);
      expect((spent.user + spent.system) / 1000, 'the runaway search ran on the server\'s thread').toBeLessThan(250);
      // The server's thread is free: a plain search from someone else answers while the bad one runs.
      const good = await searchSource(app, 'tulips', undefined, 40, 15, { caller: 'two' });
      expect(good.matches).toHaveLength(1);
      expect(over, 'the runaway search had ended before the other answered').toBe(false);
      expect(searchesRunning()).toBe(1);
      const [runaway] = started();
      expect(started()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1499);
      expect(over, 'the runaway search ended before its time limit').toBe(false);
      expect(stopped(runaway!), 'the runaway search\'s worker was ended before its time limit').toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(over).toBe(true);
      expect(await settled).toMatch(/stopped/);
      // Its worker ended with it: its match never ends by itself.
      expect(stopped(runaway!), 'the runaway search\'s worker was ended at its time limit').toBe(true);
    } finally {
      vi.useRealTimers();
    }
    // Stopped, not left running: its slot is given back when its thread has exited.
    await until('the stopped search\'s worker to exit and give its slot back', () => searchesRunning() === 0);
  });

  it('a search that has answered gives its slot back then, not when its worker has gone (HB-0851)', async () => {
    expect((await searchSource(app, 'tulips', undefined, 40, 15, { ...ROOMY, caller: 'one' })).matches).toHaveLength(1);
    expect(searchesRunning()).toBe(0); // its worker is still exiting: it was 1 here
    // So one caller can search again and again, one after another, however slowly the workers go.
    for (let i = 0; i < 4; i++) expect((await searchSource(app, 'tulips', undefined, 40, 15, { ...ROOMY, caller: 'one' })).matches).toHaveLength(1);
    await until('every search\'s worker to exit and give its slot back', () => searchesRunning() === 0);
  });

  it('one caller cannot take every search slot', async () => {
    const slow = [1, 2].map(() => searchSource(app, '^(a+)+$', 'src', 40, 15, { regex: true, ms: 800, caller: 'one' }).catch((e: Error) => e.message));
    const runaways = started();
    await expect(searchSource(app, 'tulips', undefined, 40, 15, { ...ROOMY, caller: 'one' })).rejects.toThrow(/Other searches are running/);
    expect((await searchSource(app, 'tulips', undefined, 40, 15, { ...ROOMY, caller: 'two' })).matches).toHaveLength(1);
    expect(await Promise.all(slow)).toEqual([expect.stringMatching(/stopped/), expect.stringMatching(/stopped/)]);
    // Stopped at their limit, not left to run: their match never ends by itself.
    expect(runaways.filter((w) => !stopped(w))).toEqual([]);
    await until('every search\'s worker to exit and give its slot back', () => searchesRunning() === 0);
  });

  it('the callers together have a limit of their own: each within theirs, a seventh search waits (HB-1622 review)', async () => {
    const slow = ['one', 'two', 'three'].flatMap((caller) => [1, 2].map(() => searchSource(app, '^(a+)+$', 'src', 40, 15, { regex: true, ms: 800, caller }).catch((e: Error) => e.message)));
    const runaways = started();
    expect(runaways).toHaveLength(6);
    expect(searchesRunning()).toBe(6);
    await expect(searchSource(app, 'tulips', undefined, 40, 15, { ...ROOMY, caller: 'four' })).rejects.toThrow(/Other searches are running/);
    expect((await Promise.all(slow)).filter((m) => typeof m !== 'string' || !/stopped/.test(m))).toEqual([]);
    // Stopped at their limit, not left to run: their match never ends by itself.
    expect(runaways.filter((w) => !stopped(w))).toEqual([]);
    await until('every search\'s worker to exit and give its slot back', () => searchesRunning() === 0);
    expect((await searchSource(app, 'tulips', undefined, 40, 15, { ...ROOMY, caller: 'four' })).matches).toHaveLength(1);
  });
});

describe('the report routes mask private names and known credentials, on every way out', () => {
  it('a draft about an agent, and a later edit, carry neither its name nor its key', async () => {
    const { store, f, register } = reportWorld(true);
    store.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'pantry-box', settings: {}, createdAt: 'now' } as never);
    store.insertAgent({ id: 'a1', ownerId: 'owner-1', name: 'Garden Notes', slug: 'garden-notes', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    store.insertAgent({ id: 'a2', ownerId: 'owner-1', name: 'Meal Planner', slug: 'meal-planner', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    store.insertAgentEnv({ id: 'e1', agentId: 'a1', name: 'GARDEN_KEY', secretRef: 'ref-garden', createdAt: 'now' });
    await register({
      channel: { kind: 'telegram', pool: { owns: () => false, availableCount: () => 0 } } as never, reportDoctor: async () => [{ level: 'ok', text: 'Docker 29 (made up)' }],
    });
    const h = { 'x-hatchabot-owner': 'owner-1' };
    const r = await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: h, payload: { title: 'Garden Notes is stuck', whatHappened: 'garden-notes logged seedling-42 and TOKEN=ab1 on pantry-box.', agent: 'a1' } });
    expect(r.statusCode, r.body).toBe(200);
    const d = r.json() as { id: string; title: string; body: string; issueUrl: string };
    const out = `${d.title}\n${d.body}\n${decodeURIComponent(d.issueUrl)}`;
    for (const s of ['Garden Notes', 'garden-notes', 'seedling-42', 'ab1', 'pantry-box']) expect(out, s).not.toContain(s);
    // The person's own edit is held to the same rules, and what comes back is what goes out.
    const e = await f.inject({ method: 'PATCH', url: `/v1/problem-reports/${d.id}`, headers: h, payload: { body: 'Also Meal Planner. password: rose9' } });
    const edited = e.json() as { body: string; issueUrl: string };
    expect(edited.body).toBe('Also {name}. password: ***');
    expect(decodeURIComponent(edited.issueUrl)).not.toMatch(/Meal Planner|rose9/);
    expect((await f.inject({ method: 'GET', url: `/v1/problem-reports/${d.id}`, headers: h })).json().body).toBe('Also {name}. password: ***');
  });

  it("a runner's user and host are masked wherever they turn up, as the route builds its context (HB-0405)", async () => {
    const { store, f, register } = reportWorld();
    store.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertHost({ id: 'h2', ownerId: 'owner-1', kind: 'cloud', provider: 'remote-docker', name: 'Studio', settings: { dockerHost: `ssh://someone@${['studio-laptop', 'example', 'org'].join('.')}` }, createdAt: 'now' } as never);
    await register({
      channel: { kind: 'telegram', pool: { owns: () => false, availableCount: () => 0 } } as never,
      reportDoctor: async () => [{ level: 'fail', text: 'studio-laptop did not answer; someone was asked' }],
    });
    const r = await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: { 'x-hatchabot-owner': 'owner-1' }, payload: { title: 'Drain fails', whatHappened: 'docker stop on studio-laptop.example.org failed for someone in /srv/family-name/x.' } });
    expect(r.statusCode, r.body).toBe(200);
    const d = r.json() as { body: string; issueUrl: string };
    for (const s of ['studio-laptop', 'someone', 'family-name']) {
      expect(d.body, s).not.toContain(s);
      expect(decodeURIComponent(d.issueUrl), s).not.toContain(s);
    }
  });

  it('account usernames, and members\' names in part and their chat ids, are masked as the route builds its context (HB-0405)', async () => {
    const { store, f, register } = reportWorld();
    store.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'pantry', settings: {}, createdAt: 'now' } as never);
    store.insertAgent({ id: 'a1', ownerId: 'owner-1', name: 'Garden Notes', slug: 'garden-notes', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    const chatId = '23456';
    store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'u1', role: 'user', displayName: 'Alice Example', channelUserId: chatId, status: 'active' } as never);
    store.insertLocalAccount({ id: 'owner-1', username: 'robinexample', displayName: 'Robin Sample', pwHash: 'x', pwSalt: 'x', hostOwner: true, disabled: false, createdAt: 'now' } as never);
    store.insertLocalAccount({ id: 'acct-2', username: 'kimexample', pwHash: 'x', pwSalt: 'x', hostOwner: false, disabled: false, createdAt: 'now' } as never);
    await register({
      channel: { kind: 'telegram', pool: { owns: () => false, availableCount: () => 0 } } as never, reportDoctor: async () => [],
    });
    const made = async (who: string) => (await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: { 'x-hatchabot-owner': who }, payload: { title: 'x', whatHappened: 'Alice saw it. ROBINEXAMPLE and Robin too, and KimExample; id ' + chatId + '.' } })).json() as { body: string };
    expect((await made('owner-1')).body).toContain('{name} saw it. {user} and {name} too, and {user}; id {id}.');
    // A member's report is held to their own account, not the whole list of them.
    const other = await made('acct-2');
    expect(other.body).toContain('{user}');
    expect(other.body).toContain('ROBINEXAMPLE');
  });

  it('a runner address with a malformed %-escape breaks no report route, and is still masked (HB-0405)', async () => {
    const { store, f, register } = reportWorld();
    store.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertHost({ id: 'h2', ownerId: 'owner-1', kind: 'cloud', provider: 'remote-docker', name: 'Studio', settings: { dockerHost: 'tcp://sam%ZZ@studio-laptop:2376' }, createdAt: 'now' } as never);
    await register({
      channel: { kind: 'telegram', pool: { owns: () => false, availableCount: () => 0 } } as never, reportDoctor: async () => [],
    });
    const h = { 'x-hatchabot-owner': 'owner-1' };
    const made = await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: h, payload: { title: 'Drain fails', whatHappened: 'sam%ZZ on studio-laptop could not stop it.' } });
    expect(made.statusCode, made.body).toBe(200);
    const d = made.json() as { id: string; body: string };
    expect(d.body).toContain('{user} on {host} could not stop it.');
    expect((await f.inject({ method: 'GET', url: `/v1/problem-reports/${d.id}`, headers: h })).statusCode).toBe(200);
    const e = await f.inject({ method: 'PATCH', url: `/v1/problem-reports/${d.id}`, headers: h, payload: { body: 'again on studio-laptop' } });
    expect(e.statusCode, e.body).toBe(200);
    expect((e.json() as { body: string }).body).toBe('again on {host}');
  });

  it("doctor's lines carry neither the install's own address nor a backup folder outside home (audit, 2026-10-20)", async () => {
    const { store, f, register } = reportWorld();
    store.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'pantry-box', settings: {}, createdAt: 'now' } as never);
    const was = process.env.HATCHABOT_BACKUP_DIR;
    process.env.HATCHABOT_BACKUP_DIR = '/mnt/pantry-nas/hatchabot';
    try {
      await register({
        channel: { kind: 'telegram', pool: { owns: () => false, availableCount: () => 0 } } as never, publicUrl: 'https://hatchabot.garden-example.net',
        reportDoctor: async () => [{ level: 'ok', text: 'Public URL https://hatchabot.garden-example.net' }, { level: 'warn', text: 'No backup set in /mnt/pantry-nas/hatchabot yet' }],
      });
      const r = await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: { 'x-hatchabot-owner': 'owner-1' }, payload: { title: 'Backups stopped', whatHappened: 'No backup since Monday.' } });
      expect(r.statusCode, r.body).toBe(200);
      const d = r.json() as { body: string; issueUrl: string };
      expect(d.body).toContain('Public URL https://{host}');
      expect(d.body).toContain('No backup set in {path} yet');
      expect(`${d.body}\n${decodeURIComponent(d.issueUrl)}`).not.toMatch(/garden-example|pantry-nas/);
    } finally {
      if (was === undefined) delete process.env.HATCHABOT_BACKUP_DIR; else process.env.HATCHABOT_BACKUP_DIR = was;
    }
  });

  it('a general report masks the key of every agent whose failure it carries, not only a selected one (#204)', async () => {
    const { store, f, register } = reportWorld(true);
    store.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'pantry-box', settings: {}, createdAt: 'now' } as never);
    store.insertAgent({ id: 'a1', ownerId: 'owner-1', name: 'Garden Notes', slug: 'garden-notes', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    store.insertAgentEnv({ id: 'e1', agentId: 'a1', name: 'GARDEN_KEY', secretRef: 'ref-garden', createdAt: 'now' });
    // Free text, no credential-shaped field name: only the known value can catch it.
    store.recordEvent('a1', 'runtime.failed', { message: 'login refused for seedling-42 at the gate' });
    await register({
      channel: { kind: 'telegram', pool: { owns: () => false, availableCount: () => 0 } } as never, reportDoctor: async () => [],
    });
    const r = await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: { 'x-hatchabot-owner': 'owner-1' }, payload: { title: 'Things fail', whatHappened: 'Several agents fail.' } });
    expect(r.statusCode, r.body).toBe(200);
    const d = r.json() as { body: string; issueUrl: string };
    expect(d.body).toContain('runtime.failed');
    expect(d.body).toContain('login refused for *** at the gate');
    expect(`${d.body}\n${decodeURIComponent(d.issueUrl)}`).not.toContain('seedling');
  });
});

describe('the last pass, on what the rules give, which only adds masks (HB-1996, HB-2048, HB-2049)', () => {
  // Only as text leaves (redactForView): redactForPublic, which makes the kept draft, is the rules' alone.
  const pub = (s: string) => redactForView(s, ctx);
  // Each row is masked as shown, and a second read (a kept draft read again) changes nothing.
  const table = (rows: ReadonlyArray<readonly [string, string]>) => {
    for (const [a, b] of rows) { expect(pub(a), a).toBe(b); expect(pub(b), `read again: ${a}`).toBe(b); }
  };
  const stays = (rows: readonly string[]) => { for (const a of rows) expect(pub(a), a).toBe(a); };

  it('a setting with spaces around its separator is masked as it would be without them; the next setting stays', () => {
    table([
      ['PASSWORD= plum MODE=zqdev', 'PASSWORD= *** MODE=zqdev'], ['password : plum MODE=zqdev', 'password : *** MODE=zqdev'],
      ['PASSWORD=\tplum MODE=zqdev', 'PASSWORD=\t*** MODE=zqdev'], ['db_pass= plum MODE=zqdev', 'db_pass= *** MODE=zqdev'],
      ['GARDEN_KEY= plum MODE=zqdev', 'GARDEN_KEY= *** MODE=zqdev'], ['dbPass : pl4m MODE=zqdev', 'dbPass : *** MODE=zqdev'],
      ['Uid=garden;PWD= plum;', 'Uid=garden;PWD= ***;'], ['PASSWORD= "plum(pie" MODE=zqdev', 'PASSWORD= *** MODE=zqdev'],
      ['PASSWORD= plum|echo', 'PASSWORD= ***|echo'], ['your password : hunter2', 'your password : ***'],
      ['PASSWORD= plum\\ pie MODE=zqdev', 'PASSWORD= *** MODE=zqdev'], ['password : plum # note', 'password : *** # note'],
      // Main's own forms stay as main gives them.
      ['password : TOKEN="plum pie"', 'password : TOKEN="***"'], ['DB_PASS: plum.pie', 'DB_PASS: ***'], ['PWD= /srv/app', 'PWD= {path}'],
      // A mask main wrote is left whole, never cut at its closing brace.
      ['PASSWORD= /srv/Rivergate family/x', 'PASSWORD= {path}'], ['password : /home/pat/Rivergate/x.pdf', 'password : ~/{path}'],
      ['api_key : sam@example.org', 'api_key : {email}'], ['secret : 10.0.0.7', 'secret : {private-ip}'], ['GARDEN_KEY= {path} MODE=zqdev', 'GARDEN_KEY= {path} MODE=zqdev'],
      // A JSON string's written tab before the colon.
      ['{"e":"password\\t: plum MODE=zqdev"}', '{"e":"password\\t: *** MODE=zqdev"}'],
    ]);
    expect(redactForView('token : Rose Brown', { ...ctx, people: ['Rose Brown'] })).toBe('token : {name}');
    // What the rules keep without the spaces stays with them: a sentence, a test's count, a reference, code.
    stays(['the token : expired', 'pass : ok', 'PASSWORD= $DB_PASSWORD MODE=zqdev', 'PASSWORD= getPass() MODE=zqdev', 'password : # none']);
  });

  it('a value the rules masked part of goes whole; one of more than 256 characters goes but where it starts as an option, a comment or the next setting', () => {
    // A credential known since the draft was kept: the rules mask it inside the word, and the rest of the word goes.
    table([['your password : plum***', 'your password : ***'], ['export privateKey  :\tZqtart/***.pdf --verbose', 'export privateKey  :\t*** --verbose']]);
    const long = 'a-b.'.repeat(80);
    expect(maskCredentialLayouts(`the token : ${long} ok`)).toBe('the token : *** ok');
    for (const s of [`PASSWORD= --${long}`, `PASSWORD= #${long}`, `PASSWORD= MODE=${long}`]) expect(maskCredentialLayouts(s), s).toBe(s);
  });

  it("the lines of a credential's YAML block go, real or written breaks; the next setting stays", () => {
    table([
      ['password: |\n  plum\n  pie\nMODE=zqdev', 'password: ***\n  ***\n  ***\nMODE=zqdev'], ['DB_PASS: |\n  plum\nMODE=zqdev', 'DB_PASS: ***\n  ***\nMODE=zqdev'],
      ['GARDEN_KEY: >-\n  plum\nMODE=zqdev', 'GARDEN_KEY: >-\n  ***\nMODE=zqdev'], ['pass: |\n  plum\nMODE=zqdev', 'pass: |\n  ***\nMODE=zqdev'],
      ['password : |\n  plum\nMODE=zqdev', 'password : |\n  ***\nMODE=zqdev'], ['- password: |\n    plum\n  next: 1', '- password: ***\n    ***\n  next: 1'],
      ['password: |\r\n  plum\r\nMODE=zqdev', 'password: ***\r\n  ***\r\nMODE=zqdev'], ['password: # was plum\n  pie\nMODE=zqdev', 'password: *** ***\n  ***\nMODE=zqdev'],
      ['password:\n  plum\n\n  pie\nMODE=zqdev', 'password:\n  ***\n\n  ***\nMODE=zqdev'], ['password: |\n  plum', 'password: ***\n  ***'],
      // Written inside a string, as a failure's details are: main leaves `***  plum` on the name's line.
      ['{"error":"password: |\\n  plum\\n  pie\\nMODE=zqdev"}', '{"error":"password: ***  ***\\n  ***\\nMODE=zqdev"}'],
      ['{"error":"config read:\\npassword: |\\n  plum\\nMODE=zqdev"}', '{"error":"config read:\\npassword: ***  ***\\nMODE=zqdev"}'],
      ['{"error":"password: |\\r\\n  plum\\r\\nMODE=zqdev"}', '{"error":"password: ***  ***\\r\\nMODE=zqdev"}'],
      ['{"error":"pass: |\\n  plum\\nMODE=zqdev"}', '{"error":"pass: |\\n  ***\\nMODE=zqdev"}'], ['{"error":"password: |\\n  plum"}', '{"error":"password: ***  ***"}'],
    ]);
    // A level down, in a JSON string inside another (read again, the rules make `***\\nMODE=…` a path's mask: theirs).
    const twice = (s: string) => JSON.stringify({ e: JSON.stringify({ e: s }) });
    expect(pub(twice('config read:\npassword: |\n  plum\n  pie\nMODE=zqdev'))).toBe(twice('config read:\npassword: ***  ***\n  ***\nMODE=zqdev'));
    stays(['pass: word\n  more\nMODE=zqdev', 'notes: |\n  plum\nMODE=zqdev']);
  });

  it("an option's value goes as the whole shell word, with what main left of it after its mask", () => {
    const people = { ...ctx, people: ['May Quincy'] };
    table([
      ["--password 'first''second' MODE=zqdev", '--password *** MODE=zqdev'], ['--password "plum"pie"tart" MODE=zqdev', '--password *** MODE=zqdev'],
      ['--password "ab\\"cd ef" MODE=zqdev', '--password *** *** MODE=zqdev'], ['--password "ab\\"cd ef gh" MODE=zqdev', '--password *** ***" MODE=zqdev'],
      ['--password plum\\ pie\\ tart MODE=zqdev', '--password *** *** MODE=zqdev'], ['--password=plum\\ pie MODE=zqdev', '--password=*** *** MODE=zqdev'],
      ['--password plum\\ pie,x', '--password *** ***'], ["--password 'a''b' Fernsby Family/x.pdf", '--password *** ***'],
      ['--password \\"plum pie\\" MODE=zqdev', '--password *** ***\\" MODE=zqdev'], ['--token abc123def now', '--token *** ***'],
    ]);
    expect(redactForView('run --password plum\\ Quincy Fernsby/taxes.pdf', people)).toBe('run --password *** ***');
    // An enclosing quote ends the word; an option, a setting, a comment and a reference stay.
    stays(['"--password ***", "--x"', "'--password ***', '--x'", '--password $DB_PASSWORD now', '--password *** # note', '--token *** --verbose']);
    table([['"--password plum", "--x"', '"--password ***", "--x"'], ['--password plum MODE=zqdev', '--password *** MODE=zqdev']]);
  });

  it("an option's quoted value inside a JSON string goes, a level or more down too, with every later field on its line (HB-2048)", () => {
    for (const depth of [1, 2, 3]) {
      const nest = (s: string) => { let t = s; for (let i = 0; i < depth; i++) t = JSON.stringify({ cmd: t }); return t; };
      // The rules leave `***"plum pie\"…`: the last pass reads that quote as opened there, so the line's rest goes.
      for (const a of [nest('--password "plum pie" MODE=zqdev'), nest('run --password "plum pie"')]) {
        const b = pub(a);
        expect(b, a).not.toMatch(/plum|pie/);
        expect(b, a).toMatch(/--password \*\*\*/);
        // Read again, the rules' option rule may take a backslash after the *** (theirs); no word comes back.
        expect(pub(b), `read again: ${a}`).not.toMatch(/plum|pie/);
      }
      table([[nest('--password plum\\ pie MODE=zqdev'), nest('--password *** *** MODE=zqdev')]]);
    }
    table([['{"cmd":"--password \\"plum pie\\" MODE=zqdev"}', '{"cmd":"--password ***'], ['{"cmd":"run --password \\"plum pie\\" now"}', '{"cmd":"run --password ***']]);
    // Compact JSON, as a failure's detail is kept: the fields after it go too, to the line's end (the cost, all words main showed).
    table([['{"cmd":"restic --password \\"plum pie\\" backup","error":"repository locked","code":17}', '{"cmd":"restic --password ***']]);
  });

  it("a later field the rules mask by its key stays masked after an option's quoted value, at escape levels 1, 3, 7 and 15", () => {
    const people = { ...ctx, people: ['Rose Brown', 'Will Page'] };
    const wrap = (raw: string, n: number) => { let t = raw; for (let i = 0; i < n; i++) t = JSON.stringify({ log: t }); return t; };
    // Each row: what main masks (an auth field's value, a path field's folders, a person field's names), which must not show.
    const rows: ReadonlyArray<readonly [string, RegExp]> = [
      ['{"cmd":"run --password \\"abc","auth":"\\/srv\\/x\\" zqpw zqpw2 zqpw3"}', /zqpw/],
      ['{"cmd":"run --token \\"abc","path":"\\/srv\\/x\\" Rivergate family photos"}', /Rivergate|family|photos/],
      ['{"cmd":"run --api-key \\"abc","displayName":"\\/srv\\/x\\" ROSE x WILL y"}', /ROSE|WILL/],
      ['{"cmd":"run --password \\"zqv zqw\\" ","path":"/srv/Rivergate family/x.pdf"}', /zqv|zqw|Rivergate|family/],
      ['{"cmd":"run --password \\"zqv zqw\\" ","auth":"zqa1 zqa2"}', /zqv|zqw|zqa/],
      ['{"cmd":"run --password \\"zqv zqw\\" ","cwd":"C:\\\\Users\\\\Rose\\\\Rivergate family"}', /zqv|zqw|Rose|Rivergate|family/],
    ];
    for (const [raw, shown] of rows) for (const n of [0, 1, 2, 3]) {
      const a = wrap(raw, n), b = redactForView(a, people);
      expect(b, a).not.toMatch(shown);
      expect(redactForView(b, people), `read again: ${a}`).not.toMatch(shown);
    }
  });

  it("a setting's *** takes the word after it, and a YAML line's rest, which is what an escaped space or a mask over another name left (HB-2049, HB-2060)", () => {
    table([
      // An escaped space: the rules' mask took `plum\`, and `pie` was the same value.
      ['PASSWORD=plum\\ pie MODE=zqdev', 'PASSWORD=*** *** MODE=zqdev'], ['export PASSWORD=plum\\ pie\\ tart now', 'export PASSWORD=*** *** now'],
      ['{"e":"PASSWORD=plum\\\\ pie MODE=zqdev"}', '{"e":"PASSWORD=*** *** MODE=zqdev"}'], ['password = plum\\ pie MODE=zqdev', 'password = *** *** MODE=zqdev'],
      // A colon setting first on its line is YAML: its value is the rest of the line, to a comment, a setting or a key.
      ['password: plum pie garden', 'password: *** ***'], ['- token: plum pie garden # was set by hand', '- token: *** *** # was set by hand'],
      ['db:\n  password: plum pie garden\n  user: x', 'db:\n  password: *** ***\n  user: x'], ['password: plum pie MODE=zqdev', 'password: *** *** MODE=zqdev'],
      ['{"e":"db:\\n  password: plum pie garden\\n  user: x"}', '{"e":"db:\\n  password: *** ***\\n  user: x"}'],
      // The mask of a value with a space took the next setting's name: its value is the word after the ***.
      ['password=C:/x y/Fernsby),password: hunter2 MODE=zqdev', 'password=*** *** MODE=zqdev'], ['password=/srv/x y/fernsby}password: hunter2', 'password=*** ***'],
      ['password=C:/x y/Fernsby),token : hunter2', 'password=*** ***'],
      // After a spaced separator too.
      ['I set WIFI_PASS= plum pie garden and it cannot join', 'I set WIFI_PASS= *** *** garden and it cannot join'],
    ]);
    // What is no part of the value stays: a sentence's word, an option, a setting, a key, a comment, an operator, a bracket.
    stays(['PASSWORD=*** in .env', 'token=*** --verbose', 'token=*** MODE=zqdev', 'token=*** note: kept', 'token=*** # note', 'token=*** | grep x', 'log token: *** (expired)']);
    // A setting written with spaces round its separator keeps its name (re-check D of wave 11, F3).
    table([['PASSWORD=plum api_key = quince', 'PASSWORD=*** api_key = ***'], ['export PASSWORD=plum token = medlar user=zqdev', 'export PASSWORD=*** token = *** user=zqdev']]);
  });

  it("a quoted value left open after a name goes to its line's end, and a YAML value quoted over lines goes whole (HB-2063, HB-2050)", () => {
    table([
      ['PASSWORD="plum pie', 'PASSWORD="***'], ["token: 'plum pie", "token: '***"], ['log: PASSWORD="plum', 'log: PASSWORD="***'],
      ['log: password = "plum pie', 'log: password = "***'], ["say \"hi\" password = 'plum", "say \"hi\" password = '***"],
      // An escaped quote inside: the rules read `"plum\"` as closed, so the word after the mask in quotes goes.
      ['password="plum\\" pie', 'password="***" ***'], ['log: password: "plum\\" pie\nnext: zqdev', 'log: password: "***" ***\nnext: zqdev'],
      // A level down, in a failure's details: to the end of the string it is in.
      ['{"e":"password : \\"{name} plum"}', '{"e":"password : ***"}'],
      // A single quote in a JSON string: to the string's end.
      ['{"e":"token=\'plum pie","code":17}', '{"e":"token=\'***","code":17}'],
      // A YAML value quoted over lines goes to its close, however its lines are indented (as a YAML reader takes it).
      ['password: "plum\n  pie"\nnext: 1', 'password: "***\n  ***"\nnext: 1'], ["- token: 'plum\n    pie'\n  next: 1", "- token: '***\n    ***'\n  next: 1"],
      ['db:\n  password: "plum\npie"\n  more: zqdev', 'db:\n  password: "***\n***"\n  more: zqdev'], ["  password: 'plum\r\n\tpie'", "  password: '***\r\n\t***'"],
      ['password: "plum\n\npie"', 'password: "***\n\n***"'], ['password:\n  "plum\n  pie"', 'password:\n  ***\n  ***'],
      // A value on the line below a name with nothing after its colon, of which the rules masked a part.
      ['  password:\n  plum pie\nMODE=zqdev', '  password:\n  *** ***\nMODE=zqdev'],
    ]);
    // A key or a setting that starts a line first ends the look: the value was the line's.
    table([['password: "plum\nkey: x\nzqdev"', 'password: "***\nkey: x\nzqdev"'], ['x password: "plum\nzqdev"', 'x password: "***\nzqdev"']]);
    // Written in a string, as a failure's details are (read again, the rules' block rule takes the written break: theirs).
    const written = '{"e":"password: \\"plum\\n  pie\\"\\nnext: 1"}';
    expect(pub(written)).toBe('{"e":"password: ***\\n  ***\\nnext: 1"}');
    expect(pub(pub(written))).not.toMatch(/plum|pie/);
    // Read again, the spaced setting's rule (stream S104) takes the fields after a spaced mask in a JSON string: its cost.
    const field = '{"e":"password= \\"{name} plum","code":"zqdev"}';
    expect(pub(field)).toBe('{"e":"password= ***","code":"zqdev"}');
    expect(pub(pub(field))).not.toContain('plum');
    // A reference, and a value closed on its line, are the rules' to judge.
    stays(['PASSWORD="$DB_PASSWORD', 'password: "***"', 'if password == "zqdev', 'password += "zqdev', 'password != "zqdev', 'password="***" in .env', 'password="***" --verbose',
      'password: "***" # c', '{"password": "***" }', 'PASSWORD="***" failed']);
  });

  it("a setting's value the rules cut at a JSON string's escaped quote or written tab goes whole, at each escape level (HB-2064)", () => {
    for (const depth of [1, 2, 3]) {
      const nest = (s: string) => { let t = s; for (let i = 0; i < depth; i++) t = JSON.stringify({ msg: t }); return t; };
      for (const a of [nest('password=zq4sent"zqsentb" MODE=zqdev'), nest('password=\t"plum pie" MODE=zqdev'), nest('api_key=\t"plum" now'), nest('PASSWORD="plum pie'), nest('password = "plum')]) {
        const b = pub(a);
        expect(b, a).not.toMatch(/zq4sent|zqsentb|plum|pie/);
        expect(pub(b), `read again: ${a}`).not.toMatch(/zq4sent|zqsentb|plum|pie/);
      }
    }
    // The rest of the JSON string goes with it; its close and the fields after it stay, and the JSON is whole again.
    table([['{"msg":"password=zq4sent\\"zqsentb\\"","code":17}', '{"msg":"password=***","code":17}']]);
    expect(JSON.parse(pub('{"msg":"password=zq4sent\\"zqsentb\\"","code":17}'))).toEqual({ msg: 'password=***', code: 17 });
    // A failure's details, as kept (redactReportSecrets) and then read.
    const detail = redactReportSecrets(JSON.stringify({ error: 'login failed: password=\t"plum pie"' }));
    expect(detail).toContain('pie');
    const built = buildReport({ title: 'It failed', whatHappened: 'It failed.', by: 'person' }, { ...facts, failures: [{ at: '2026-10-06T10:00:00Z', event: 'runtime.failed', detail }] }, ctx);
    expect(redactForView(built.body, ctx)).not.toMatch(/plum|pie/);
  });

  it('a value in braces a person wrote goes; a value of masks alone with an escaped space after it, a level down, goes on past it (HB-2066)', () => {
    table([['PASSWORD= {plum} MODE=zqdev', 'PASSWORD= *** MODE=zqdev'], ['db_pass= {plum-pie}', 'db_pass= ***'], ['--password {plum} now', '--password *** ***'], ['password : {secret-plum}', 'password : ***'],
      // The word after it is read as after a mask, and after the `***}` the rules leave of `PASSWORD={plum}`.
      ['PASSWORD= {plum} pie', 'PASSWORD= *** ***'], ['PASSWORD={plum} pie', 'PASSWORD=***} ***'], ['PASSWORD= {plum} in .env', 'PASSWORD= *** in .env']]);
    for (const a of ['{"log":"{\\"cmd\\":\\"--password \'{name}\'\\\\\\\\ plum\\"}"}', '--password \'{name}\'\\ plum']) expect(pub(a), a).not.toContain('plum');
    // One shaped like a mask the rules write cannot be told from theirs (nothing marks theirs): it stays, as before.
    stays(['PASSWORD= {path} MODE=zqdev']);
  });

  it("reads what the view's other steps gave, so their reads are as before: nothing they mask shows", () => {
    // Read before the option's rule, the token's word took the line's quotes, and the option's rule then read less.
    table([['{"cmd":"run --password \\"plum pie\\" token=zqt9 tart","path":"/srv/x y/a.pdf"}', '{"cmd":"run --password ***'],
      // A YAML line's value ends at a written break: the block rule takes the lines below it, the setting's too.
      ['- password: # note\\n   /srv/plum\\npie Photos/x.pdf\\n  MODE=zqdev', '- password: *** ***\\n   ***']]);
  });

  it('reads no further than the close of the JSON string a setting or an option is in: the fields after it stay, and the JSON stays whole', () => {
    const rows: Array<[string, string]> = [
      // The word after a setting's ***, after an escaped space, after a spaced separator, and a YAML line's rest.
      ['{"error":"login failed","detail":"token: abc123 expired","code":401}', '{"error":"login failed","detail":"token: *** ***","code":401}'],
      ['{"msg":"PASSWORD=plum\\\\ pie","code":17,"more":"ok"}', '{"msg":"PASSWORD=*** ***","code":17,"more":"ok"}'],
      ['{"e":"db:\\n  password: plum pie","code":1}', '{"e":"db:\\n  password: *** ***","code":1}'],
      // A value in braces a person wrote, and the word after it.
      ['{"e":"PASSWORD= {plum} pie","code":1}', '{"e":"PASSWORD= *** ***","code":1}'],
      // An option's value, and the word after it.
      ['{"cmd":"run;--password plum","exit":1}', '{"cmd":"run;--password ***","exit":1}'], ['{"cmd":"run;--password plum pie","exit":1}', '{"cmd":"run;--password *** ***","exit":1}'],
      // A string a level down closes at its escaped quote.
      [JSON.stringify({ log: JSON.stringify({ msg: 'token: abc123 expired', code: 401 }), code: 2 }), JSON.stringify({ log: JSON.stringify({ msg: 'token: *** ***', code: 401 }), code: 2 })],
      [JSON.stringify({ log: JSON.stringify({ cmd: 'run;--password plum pie', exit: 1 }) }), JSON.stringify({ log: JSON.stringify({ cmd: 'run;--password *** ***', exit: 1 }) })],
    ];
    // A spaced setting first on a written line (read again, the spaced setting's rule, stream S104's, takes the fields
    // after a spaced mask in a JSON string, as it does on main: its cost, no value shown).
    const spaced = '{"e":"x\\n  password : plum pie","code":1}';
    expect(pub(spaced)).toBe('{"e":"x\\n  password : ***","code":1}');
    expect(pub(pub(spaced))).not.toMatch(/plum|pie/);
    table(rows);
    for (const [a] of [...rows, [spaced]]) expect(Object.keys(JSON.parse(pub(a!))), a).toEqual(Object.keys(JSON.parse(a!)));
    // A mask with nothing after it but the string's close is left as it is.
    stays(['{"msg":"api_key = *** ","code":401,"status":"failed"}']);
    // A quote left open in a string a level or two down goes to that string's close at its own level, and a quote
    // written further down than its string with no close goes to the close of the string it is in; a mask never takes
    // the backslash from an escaped quote after it (release review C of wave 11). Each string, at every level, stays JSON.
    const nested = (o: unknown) => JSON.stringify(o);
    const deep: Array<[string, string]> = [
      [nested({ log: nested({ msg: "token: 'plum pie", code: 401, more: 'ok' }), n: 2 }), nested({ log: nested({ msg: "token: '***", code: 401, more: 'ok' }), n: 2 })],
      [nested({ log: nested({ log: nested({ msg: "token: 'plum pie", code: 401 }), n: 2 }) }), nested({ log: nested({ log: nested({ msg: "token: '***", code: 401 }), n: 2 }) })],
      [nested({ log: nested({ cmd: "run;--client-secret='plum -h x", code: 2 }) }), nested({ log: nested({ cmd: "run;--client-secret='***", code: 2 }) })],
      [nested({ e: 'DB_PASS = \\"plum pie', c: 'ok' }), nested({ e: 'DB_PASS = ***', c: 'ok' })],
      [nested({ e: nested({ e: 'DB_PASS = \\"plum pie', c: 'ok' }) }), nested({ e: nested({ e: 'DB_PASS = ***', c: 'ok' }) })],
      [nested({ cmd: 'x]--secret \u2018plum pie\u2019"', exit: 1, k: 'ok' }), nested({ cmd: 'x]--secret ***"', exit: 1, k: 'ok' })],
      // What the rules left glued to a mask, then the string's close.
      [nested({ detail: "dbPassword: plum'pie tart'", code: 401, more: 'ok' }), nested({ detail: 'dbPassword: ***', code: 401, more: 'ok' })],
    ];
    table(deep);
    // A quote that closes the string after a setting, with what ends a field after it, opens no value (F2); one with a
    // letter after it still does (HB-2063).
    stays(['{"code":401,"msg":"login refused: empty password="} retrying in 5 s', '{"code":401,"msg":"empty token: "} retry in 5 s', 'warn: {"code":401,"msg":"secret="} (attempt 3)']);
    table([['log "x PASSWORD="plum pie', 'log "x PASSWORD="***']]);
    const parsesAll = (t: string): boolean => { const v = JSON.parse(t) as Record<string, unknown>; return Object.values(v).every((x) => typeof x !== 'string' || !/^[{[]/.test(x) || parsesAll(x)); };
    for (const [a] of deep) expect(parsesAll(pub(a)), a).toBe(true);
    // HB-2064's form a level or two down: to the escaped close of the string the setting was in, not the outer one's
    // (re-check D of wave 11, F1). Read again, main's rules take the backslash after a mask (`***\"` becomes `***"`), as
    // from their own text in that shape: nothing more shows.
    for (const [a, b] of [
      [nested({ stderr: nested({ cmd: 'login password="plum" failed', code: 1 }), code: 500 }), nested({ stderr: nested({ cmd: 'login password=***', code: 1 }), code: 500 })],
      [nested({ e: nested({ e: nested({ msg: 'token: plum"pie" tart', code: 17 }), code: 500 }), code: 501 }), nested({ e: nested({ e: nested({ msg: 'token: ***', code: 17 }), code: 500 }), code: 501 })],
    ] as Array<[string, string]>) {
      expect(pub(a), a).toBe(b);
      expect(parsesAll(pub(a)), a).toBe(true);
      expect(pub(pub(a)), a).not.toMatch(/plum|pie|tart/);
    }
    // A written block's line two strings down, as the last pass's own run of the block rule reads it. Read again, stream
    // S104's run (as it wrote it, which ends a written line only at a quote no backslash escapes) takes the rest of the
    // outer string, as it does from main's own text in that shape: nothing more shows.
    const block = nested({ log: nested({ log: nested({ e: 'x\n  PASSWORD : $SECRET ***  user: plum', code: 1 }), n: 2 }), n: 3 });
    expect(pub(block)).toBe(nested({ log: nested({ log: nested({ e: 'x\n  PASSWORD : ***  ***', code: 1 }), n: 2 }), n: 3 }));
    expect(parsesAll(pub(block))).toBe(true);
    expect(pub(pub(block))).not.toContain('plum');
  });

  it("an open quote after a YAML name in a person's words masks no line of the report's own: its sections, the doctor's lines and the footer stay", () => {
    for (const whatHappened of ["I put this in the file:\ntoken: 'abc\nThe bot stopped after that.", 'password: "plum\nIt stopped.', "token: 'plum\nIt doesn't start, it's stuck."]) {
      const body = buildReport({ title: 'It stopped', whatHappened, by: 'person' }, facts, ctx).body;
      const view = redactForView(body, ctx);
      expect(view, whatHappened).not.toMatch(/abc|plum/);
      for (const kept of ['### Environment', '### hatchabot doctor', 'Docker 29', '### Recent failures', '<sub>', 'The bot stopped after that.', 'It stopped.', "It doesn't start, it's stuck."].filter((k) => body.includes(k))) {
        expect(view, `${whatHappened}: ${kept}`).toContain(kept);
      }
      expect(view.split('\n').length).toBe(body.split('\n').length);
    }
    // The look for its close stops at a heading, a fence or a tag, and after six lines.
    table([['password: "plum\n### Next\nx"', 'password: "***\n### Next\nx"'], ['password: "plum\n```\nx"', 'password: "***\n```\nx"'],
      ['password: "plum\n<sub>x"', 'password: "***\n<sub>x"'], [`password: "plum\n${'a\n'.repeat(6)}pie"`, `password: "***\n${'a\n'.repeat(6)}pie"`],
      [`password: "plum\n${'a\n'.repeat(5)}pie"`, `password: "***\n${'***\n'.repeat(5)}***"`]]);
  });

  it('a spaced colon setting first on a written line after an indent has its value masked, as on a real line', () => {
    table([['{"e":"x\\n  password : plum"}', '{"e":"x\\n  password : ***"}'], ['{"e":"x\\r\\n  token : plum"}', '{"e":"x\\r\\n  token : ***"}'],
      ['{"e":"db:\\n  password : hunter"}', '{"e":"db:\\n  password : ***"}'], ['{"e":"x\\n  password : plum pie # c\\n  user: x"}', '{"e":"x\\n  password : *** # c\\n  user: x"}'],
      ['{"e":"x\\n\\t  password : plum"}', '{"e":"x\\n\\t  password : ***"}']]);
    // A sentence's word after it, and a written tab with a word before it on its line (as a real one is), stay.
    stays(['{"e":"the\\n  password : is wrong"}', '{"e":"x\\t  password : plum"}']);
  });

  it('keeps each line break in what it masks: a word that goes on after a backslash at a line end loses no line', () => {
    table([['db_pass\t：\t“plum pie” \\\r\nnext: 1', 'db_pass\t：\t*** ***\r\nnext: 1'], ['token: “plum pie” \\\nnext: 1', 'token: “***” \\\nnext: 1']]);
    for (const s of ['db_pass\t：\t“plum pie” \\\r\nnext: 1', 'token=*** pie\\\r\nx', 'run;--password plum\\\r\nx', '"x": "token=***\\\r\npie"']) {
      for (const br of ['\n', '\r']) expect(maskCredentialLayouts(s).split(br).length, JSON.stringify(s)).toBe(s.split(br).length);
    }
  });

  it("an option after punctuation or a written break, or with a written tab after it, has its value masked (HB-2060's second credential)", () => {
    table([
      ['password=C:/x y/Fernsby;--password hunter2', 'password=***;--password ***'], ['run;--password plum', 'run;--password ***'], ['x)|--token plum', 'x)|--token ***'],
      ['FLAGS=--password plum', 'FLAGS=--password ***'], ['{"e":"x\\n--token plum"}', '{"e":"x\\n--token ***"}'], ['{"cmd":"mysql --password\\tplum -h db"}', '{"cmd":"mysql --password\\t*** -h db"}'],
      // A written tab a level down.
      [JSON.stringify({ log: JSON.stringify({ cmd: 'mysql --password\\tplum -h db' }) }), JSON.stringify({ log: JSON.stringify({ cmd: 'mysql --password\\t*** -h db' }) })],
      // Each mark MORE_OPTION reads before an option, and a written \r.
      ['x,--password plum', 'x,--password ***'], ['x&--token plum', 'x&--token ***'], ['x}--password plum', 'x}--password ***'], ['x]--password plum', 'x]--password ***'],
      ['x`--password plum', 'x`--password ***'], ['x[--password plum', 'x[--password ***'], ['{"e":"x\\r--token plum"}', '{"e":"x\\r--token ***"}'],
    ]);
  });

  it('a draft kept before, in the forms main stored, loses the rest of each value as it is read', () => {
    table([
      ["--password ***'second' MODE=zqdev", '--password *** MODE=zqdev'], ['--password ***"tart" MODE=zqdev', '--password *** MODE=zqdev'],
      ['--password *** pie MODE=zqdev', '--password *** *** MODE=zqdev'], ['--password *** ef gh" MODE=zqdev', '--password *** ***" MODE=zqdev'],
      ['{"cmd":"--password ***\\"plum pie\\\\\\""}', '{"cmd":"--password ***'], ['password: ***\n  plum\nMODE=zqdev', 'password: ***\n  ***\nMODE=zqdev'],
      ['{"error":"password: ***  plum\\n  pie\\nMODE=zqdev"}', '{"error":"password: ***  ***\\n  ***\\nMODE=zqdev"}'], ['PASSWORD= plum MODE=zqdev', 'PASSWORD= *** MODE=zqdev'],
    ]);
  });

  it('only writes ***: what it gives is what it was given with some stretches made ***', () => {
    const pieces = ['password', 'PASSWORD', 'DB_PASS', 'pass', 'token', '--password', '--token', ':', '=', ' ', '  ', '\t', '\n', '\r\n', '\\n', '\\r', '"', "'", '\\',
      '\\"', '***', '{name}', 'plum', 'pie', '|', '>-', '#', '-', ',', '}', '{', '$X', 'MODE=zqdev', '(', ')', ';', '- ', 'cmd',
      // What the setting rules read (HB-2049, HB-2060, HB-2063, HB-2064, HB-2066).
      '***"', "***'", '***\\', '"plum', "'plum", '{plum}', 'in', 'C:/x y/M),', '\\t', '`', 'key: ', '=\t'];
    let seed = 2026;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
    const escape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (let n = 0; n < 4000; n++) {
      let s = '';
      for (let k = 2 + (next() % 15); k > 0; k--) s += pieces[next() % pieces.length];
      const out = maskCredentialLayouts(s);
      // Each *** stands for a stretch of one line: a line break deleted beside a mask fails it.
      expect(new RegExp(`^${out.split('***').map(escape).join('[^\\n\\r]*?')}$`).test(s), `${JSON.stringify(s)} -> ${JSON.stringify(out)}`).toBe(true);
      for (const br of ['\n', '\r']) expect(out.split(br).length, `${br === '\n' ? 'LF' : 'CR'}: ${JSON.stringify(s)} -> ${JSON.stringify(out)}`).toBe(s.split(br).length);
    }
  });

  it("is not in the kept draft: buildReport and redactForPublic give the rules' text, so a clip's window and a later read are theirs", () => {
    // A value the last pass masks early in a failure's detail pulls no later word into its window, which is its start alone.
    const detail = JSON.stringify({ error: `config read:\npassword: |\n${'  plum pie tart garden\n'.repeat(16)}MODE=dev`, cmd: 'unlock --passphrase\tzqtart' });
    const built = buildReport({ title: 'PASSWORD= plum', whatHappened: 'It failed.', by: 'person' },
      { ...facts, failures: [{ at: '2026-10-06T10:00:00Z', event: 'runtime.failed', detail }] }, ctx);
    expect(built.title).toBe('PASSWORD= plum');
    expect(redactForPublic('PASSWORD= plum MODE=zqdev', ctx)).toBe('PASSWORD= plum MODE=zqdev');
    for (const text of [built.body, redactForView(built.body, ctx)]) expect(text).not.toContain('zqtart');
    expect(redactForView(built.body, ctx)).not.toMatch(/plum|garden/);
    expect(redactForView(built.title, ctx)).toBe('PASSWORD= ***');
    // A credential learned after the draft was kept: the rules mask its whole value, and the last pass leaves their mask.
    const kept = redactForPublic('I set WIFI_PASS= plum pie garden and it cannot join', ctx);
    expect(redactForView(kept, ctx)).toBe('I set WIFI_PASS= *** *** garden and it cannot join');
    expect(redactForView(kept, { ...ctx, secrets: ['plum pie garden'] })).toBe('I set WIFI_PASS= *** and it cannot join');
  });

  it('is the public masking\'s alone: redactSecrets, which other places use, reads these as before', () => {
    for (const [a, b] of [['the token : expired', 'the token : expired'], ['PASSWORD= plum', 'PASSWORD= plum'], ['password: |\n  plum', 'password: ***\n  plum']] as const) {
      expect(redactSecrets(a), a).toBe(b);
    }
  });

  // The last pass alone, so the rules' own time cannot hide it; CPU time (cpuMs), as a ratio, never a wall-clock budget.
  it('a short run of stars before a letter takes no longer for twice the stars, as a draft leaves and in the list (release review C of wave 11)', () => {
    // A run of stars inside a repeated group could be split every way before the letter that ends the match: 28 stars
    // took seconds. Each form reaches one of the two patterns: the spaced setting's (ONLY_MASKS, stream S104's) and
    // the last pass's own readers' (ONLY_RULES_MASKS: an open quote, a quote's look below a name, an option, braces).
    const stars = (k: number) => '*'.repeat(k);
    for (const form of [(k: number) => `PASSWORD= ${stars(k)}x`, (k: number) => `PASSWORD="${stars(k)}x`, (k: number) => `token: '${stars(k)}x`,
      (k: number) => `password: "a\n${stars(k)}x"`, (k: number) => `run;--password ${stars(k)}x`, (k: number) => `PASSWORD= {plum}${stars(k)}x`]) {
      for (const [path, read] of [['redactForView', (t: string) => redactForView(t, ctx)], ["the list's titles", lastPass]] as const) {
        const a = cpuMs(() => read(form(12))), b = cpuMs(() => read(form(24)));
        expect(b, `${path}: ${form(3)}`).toBeLessThan(4 * Math.max(a, 1) + 20);
      }
    }
  });

  describe('takes time in step with the text', () => {
    // 60,000 against 480,000 characters, where the pass takes milliseconds, so the floor hides no small quadratic (HB-2066):
    // eight times the text, eight times the time when linear and 64 times when quadratic, against a bound of 24 times, so a
    // loaded machine's noise (CI once read the 240,000 run at three times its time here, PR #518) has room and a quadratic
    // still fails. The best of up to three rounds each: a collection of an earlier test's garbage during one read (cpuMs
    // counts the collector's threads) passes on a later round; a step that grows faster than the text fails every round.
    const scales = (f: (n: number) => string) => {
      let a = Infinity, b = Infinity;
      for (let round = 0; round < 3 && !(b < 24 * Math.max(a, 1) + 10); round++) {
        a = Math.min(a, cpuMs(() => maskCredentialLayouts(f(60_000))));
        b = Math.min(b, cpuMs(() => maskCredentialLayouts(f(480_000))));
      }
      expect(b).toBeLessThan(24 * Math.max(a, 1) + 10);
    };
    const rep = (u: string, n: number) => u.repeat(Math.ceil(n / u.length)).slice(0, n);
    for (const [name, f] of [
      ["an option's pieces", (n: number) => '--password ' + rep("'a'", n)], ['masked options, each with a word after it', (n: number) => rep('--password *** a ', n)],
      ['a chain of escaped spaces', (n: number) => '--password plum ' + rep('a\\ ', n)], ["a name's *** and two spaces on one written line", (n: number) => rep('password: ***  a ', n)],
      ['spaced colons', (n: number) => rep('password : ', n)], ['spaced settings with a value', (n: number) => rep('PASSWORD= a ', n)],
      ['block names on their own lines', (n: number) => rep('password:\n', n)], ['one long block', (n: number) => 'password: |\n' + rep('  plum\n', n)],
      ['one long written block', (n: number) => 'password: |' + rep('\\n  plum', n)], ['escaped quotes after an option, none closed', (n: number) => rep('--password \\"a ', n)],
      ['three backslashes and a quote after an option', (n: number) => rep('--password \\\\\\"a ', n)], ['quotes after a mask', (n: number) => '--password *** ' + rep('a" ', n)],
      ['unclosed quotes after a spaced setting', (n: number) => rep('PASSWORD= "a ', n)], ['names after written breaks on one line', (n: number) => rep('password: x ', n - 2) + '\\n'],
      // Runs with no space: each name in one reads the rest of the run as its value (release review C).
      ...['pw\\t:', 'KEY\\t:', 'pass\\t\uFF1A', 'pass\\t:/', 'sshKey\\t:', 'n_pass\\t:', 'test_pass\\t:', 'pass\\t:{path}', 'pw\\t:x\\ ', 'pw :pw :', 'Pwd= x;']
        .map((u) => [`a run of ${JSON.stringify(u)}`, (n: number) => rep(u, n)] as const),
      ['a run of written tabs', (n: number) => rep('\\t', n)], ['spaces and written tabs', (n: number) => rep(' \\t\\t\\t', n)],
      ['options glued to written tabs', (n: number) => rep('(--token=\\t', n)], ['options glued to written tabs, then a space', (n: number) => rep('(--token=\\t ', n)],
      // What the setting rules read, in runs with and without spaces (HB-2049, HB-2050, HB-2060, HB-2063, HB-2064, HB-2066).
      ...['pw=*** a ', 'pw=***a', 'pw=*** ', 'pw=***"a', 'pw=***"', 'pw:***\\"a', 'pw=***\\', 'PASSWORD="a ', 'pw="a', "pw='a ", "pw='a", "pw='", 'pw="',
        'password: *** a b\n', 'password: *** a', '\\npw: *** a', '\\npw: *** ', 'pw: *** : a ', 'pw=*** in ', 'pw=*** a: ', 'pw=*** a\\ ', 'pw=*** a\\',
        'pw=***\\"', 'pw: *** #', ';--password a', '\\t--token\\ta', '\\n--token a ', 'pw= {a}', 'pw:"', 'x\\npw: "a', 'pw=***"a\\n', 'password: "a\n  b', "pw=***'a",
        'pw=*** ***', 'pw\\t:', 'a: *** b c d e f ', 'password: "a\n', 'password: "a\nb\n', "pw: 'a\n\n", 'pw:\n  *** a\n', 'pw:\\n  *** a ', 'pw:\n"a\n',
        'pw: "a\n' + 'b\n'.repeat(50), "pw: 'a''\n", 'pw: "a\\"\n', 'pw:\r\n  *** a\r\n', 'pw:"a\n', "pw:'a\n\n", 'pw:\n***a\n',
        'pw="***" a ', 'pw=\\"***\\" a ', "pw='***'a", 'pw=\\"a', 'pw=\\"', 'pw = \\\\\\"a ', 'pw\\\\\\"', '{"e":"pw=\\"a"}', 'pw = "a', '--password {a} ', ';--token a b ', "--password '{name}'\\\\ a ", 'x\\n--token=a ', '{a}', 'pw={a} ', '--pass\\t{a}', 'pw= {a} b ', 'pw=***} a ', 'pw= {a}{b} ', '--token\\\\\\t', ';--token\\\\t\\\\ta ',
        // The close of the JSON string a reader stops at, a quote's look below a name, a spaced setting on a written line.
        '{"e":"pw: a b","c":1}', '"pw=*** a",', '\\"pw=*** a\\",', '"--password a b",', 'pw: "a\n### h\n', "pw: 'it's\n", 'pw: "a\n```\n', '\\n  pw : a ', '\\n  pw : a', '\\n\\t pw : ',
        // A glued quote a level down, a quote that closes the string after a setting, a spaced setting after a mask (re-check D).
        '{"e":"{\\"c\\":\\"pw=***"a b\\",\\"k\\":1}"}', '{"m":"pw="} x ', '{"m":"pw="     ', 'pw=*** a = b ', 'pw=*** a          '].map((u) => [`a run of ${JSON.stringify(u)}`, (n: number) => rep(u, n)] as const),
    ] as const) it(name, () => scales(f));
  });
});

describe('the paths the rules passed over, masked by a last pass that only writes {path} (HB-2036, HB-2037, HB-2059)', () => {
  // Only as text leaves (redactForView, and the list's titles): the kept draft is redactForPublic's, as before.
  const pub = (s: string) => redactForView(s, ctx);
  // Each row is masked as shown, and a second read (an edit kept and shown again) changes nothing.
  const table = (rows: ReadonlyArray<readonly [string, string]>) => {
    for (const [a, b] of rows) { expect(pub(a), a).toBe(b); expect(pub(b), `read again: ${a}`).toBe(b); }
  };
  const stays = (rows: readonly string[]) => { for (const a of rows) expect(pub(a), a).toBe(a); };
  const FOLDERS = /Rivergate|rivergate|Family|tax returns/;
  const escape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  /** Whether `out` is `inp` with stretches of a line made `mask`, and no mask of `inp` cut (a cut one leaves a stray brace or star). */
  const onlyMasks = (inp: string, out: string, mask = /\{path\}/) => {
    // Each mask stands for a stretch of one line that is not empty: a mask put in with nothing under it is no stretch made one.
    if (!new RegExp(`^${out.split(mask).map(escape).join('[^\\n\\r]+?')}$`).test(inp)) return false;
    const strays = (t: string) => { const r = t.replace(/\{[a-z-]+\}|\*\*\*/g, ''); return [...'{}*'].map((c) => r.split(c).length); };
    const before = strays(inp);
    return strays(out).every((n, i) => n <= before[i]!) && ['\n', '\r'].every((br) => out.split(br).length === inp.split(br).length);
  };

  it('two paths joined by a bracket, a space and a bracket, a quote or a comma: the second masked whole, what closes it kept (HB-2036)', () => {
    table([
      ['/srv/x (C:/Rivergate Family)', '{path}:{path})'], ['/srv/x(C:\\Rivergate Family)', '{path}:{path})'], ['/srv/x(smb://nas/Rivergate)', '{path}:{path})'],
      ['/srv/x[C:/Rivergate Family]', '{path}:{path}]'], ['/srv/x{C:/Rivergate Family}', '{path}:{path}}'], ['/srv/x,(C:/Rivergate Family)', '{path}:{path})'],
      ['/srv/x’C:/Rivergate Family', '{path}:{path}'], ['/srv/x（C:/Rivergate Family）', '{path}:{path}）'], ['/srv/x(C:\\tax returns\\x.pdf)', '{path}:{path})'],
      // Inside quotes, to the quote's close (D), at a JSON writer's levels too.
      ['"/srv/x\'C:/Rivergate family"', '"{path}:{path}"'], ['`/srv/x\'C:/Rivergate family`', '`{path}:{path}`'],
      ['{"m":"/srv/x\'C:/Rivergate family"}', '{"m":"{path}:{path}"}'], ['{"m":"see \\"/srv/x\'C:/Rivergate family\\" ok"}', '{"m":"see \\"{path}:{path}\\" ok"}'],
      // After any mask: a credential's value, main's cut one, a machine's, an address.
      ['DB_PASS = /srv/quillon (C:/Rivergate Family)', 'DB_PASS = ***:{path})'], ['token = /srv/x(C:/Rivergate Family)', 'token = ***}:{path})'],
      ['token = /srv/x(smb://nas/Rivergate)', 'token = ***}:{path})'], ['scp x pat@kitchen-box:/Rivergate Family', 'scp x {user}@{host}:{path}'],
      ['mount 10.0.0.5:/Rivergate /mnt', 'mount {private-ip}:{path} /mnt'], ['file://nas:8080/C:/Rivergate', 'file://{path}:{path}'],
      ['~/notes(C:/Rivergate Family) ok', '~/{path}:{path}) ok'], ['see {path}:/Rivergate Family\\/x and {host}:\\\\nas\\Rivergate', 'see {path}:{path} and {host}:{path}'],
    ]);
  });

  it('a drive, a scheme, a share or a home inside a path the rules kept is masked, the kept path left as it was (HB-2036)', () => {
    table([
      ['/tmp/x(smb://nas/Rivergate)', '/tmp/x(smb://{path})'], ['~/.npm/x(c:/rivergate)', '~/.npm/x({path})'], ['$HOME/.npm/x(c:/rivergate)', '$HOME/.npm/x({path})'],
      ['${HOME}/.npm/x(smb://nas/rivergate)', '${HOME}/.npm/x(smb://{path})'], ['~/.config/app(smb://nas/Rivergate)', '~/.config/app(smb://{path})'],
      ['file:///tmp/x(c:/rivergate)', 'file:///tmp/x({path})'],
      ['/tmp/a(~/.b(~/.b(c:/rivergate', '/tmp/a(~/.b(~/.b({path}'],
    ]);
    // After a kept route or command, the rules read the mask as more of it on a second read, which only masks more.
    for (const [a, b] of [['/v1/x(C:/Rivergate Family)', '/v1/x({path})'], ['/usr/bin/docker(c:/rivergate)', '/usr/bin/docker({path})'],
      ['/v1/x(~/Rivergate Family)', '/v1/x(~/{path})'], ['/v1/x($HOME/Rivergate Family)', '/v1/x($HOME/{path})'], ['/v1/x(\\\\nas\\Rivergate Family)', '/v1/x({path})'],
      ['/v1/x(~jane/Rivergate Family)', '/v1/x({path})'], ['file:///usr/lib/x.so(c:/rivergate)', 'file:///usr/lib/x.so({path})']] as const) {
      expect(pub(a), a).toBe(b);
      expect(onlyMasks(b, pub(b)) && !FOLDERS.test(pub(b)), `read again: ${a}`).toBe(true);
    }
  });

  it('every first path, joiner and second path, in chains of 1 to 12: no folder of the second shows', () => {
    const firsts = ['/srv/quillon', 'C:\\work', '~/notes', 'file:///srv/x', '/v1/x', '/usr/bin/docker', '/tmp/x', '~/.npm/x', '$HOME/.npm/x', '${HOME}/.npm/x', '~/.config/app', 'file:///usr/lib/x.so', 'file:///tmp/x'];
    const joins = [['(', ')'], ['[', ']'], ['{', '}'], ["'", "'"], ['’', '’'], ['（', '）'], [' (', ')'], [' [', ']'], [',(', ')']] as const;
    const seconds = ['C:/Rivergate Family', 'c:/rivergate', 'C:\\Rivergate Family', 'smb://nas/Rivergate', 'file:///C:/Rivergate Family'];
    // After a kept slash path, leads with no colon: the rules' scan went on past them.
    const afterSlash = ['~/Rivergate Family', '$HOME/Rivergate Family', '\\\\nas\\Rivergate Family', '~jane/Rivergate Family'];
    for (const f of firsts) for (const [open, close] of joins) for (const second of /^\/(?:v1|usr|tmp)\//.test(f) ? [...seconds, ...afterSlash] : seconds) {
      for (const k of [1, 2, 5, 12]) {
        const a = `${(f + open).repeat(k)}${second}${close} ok`;
        const v = pub(a);
        expect(v, a).not.toMatch(FOLDERS);
        expect(v.endsWith(' ok'), a).toBe(true);
      }
    }
  });

  it('an escaped address outside a JSON string, with a port, a bracketed host, a user or a drive, a level down too, bare or quoted (HB-2037, HB-2059)', () => {
    table([
      ['see file:\\/\\/\\/C:\\/Rivergate Family\\/x.pdf ok', 'see file:\\/\\/{path} ok'], ["path='file:\\/\\/\\/C:\\/Users\\/jane\\/tax returns'", "path='file:\\/\\/{path}'"],
      ["path='file:\\/\\/\\/C:\\/Rivergate family' ok", "path='file:\\/\\/{path}' ok"], ['see `file:\\/\\/\\/C:\\/Rivergate family` ok', 'see `file:\\/\\/{path}` ok'],
      ['smb:\\/\\/nas\\/Rivergate\\/x', 'smb:\\/\\/{path}'], ['unix:\\/\\/\\/run\\/rivergate\\/x.sock', 'unix:\\/\\/{path}'], ['see unix:\\/\\/{path} ok', 'see unix:\\/\\/{path} ok'],
      ['see sftp:\\/\\/[fe80::1]:22\\/Rivergate\\/x ok', 'see sftp:\\/\\/{path} ok'], ['see file:\\/\\/nas:8080\\/C:\\/Rivergate ok', 'see file:\\/\\/{path} ok'],
      ['sftp:\\/\\/pat@nas\\/Rivergate\\/x', 'sftp:\\/\\/{path}'],
      // A later word with a plain slash is no part of the address, and makes it no regex (review 1 of S113).
      ['see sftp:\\/\\/[fe80::1]:22\\/Rivergate\\/x 1/2 ok', 'see sftp:\\/\\/{path} 1/2 ok'], ['see file:\\/\\/nas:8080\\/C:\\/Rivergate and w/o the rest', 'see file:\\/\\/{path} and w/o the rest'],
      ['cp file:\\/\\/\\/C:\\/Users\\/Jane\\/Tax Returns\\/x.pdf to a/b', 'cp file:\\/\\/{path} to a/b'], ['see file:\\/\\/\\/C:\\/Rivergate\\/x.pdf, a/b ok', 'see file:\\/\\/{path}, a/b ok'], ["(ftp:\\/\\/nas\\/it's\\/Rivergate)", '(ftp:\\/\\/{path})'], ["see file:\\/\\/nas\\/Rivergate' ok", "see file:\\/\\/{path}' ok"], ['see file:\\\\\\/\\\\\\/nas:8080\\\\\\/C:\\\\\\/Rivergate ok', 'see file:\\\\\\/\\\\\\/{path} ok'],
      ['url: "smb:\\\\\\/\\\\\\/nas\\\\\\/Rivergate family"', 'url: "smb:\\\\\\/\\\\\\/{path}"'], ['{"cmd":"cp a file:\\\\\\/\\\\\\/\\\\\\/C:\\\\\\/Rivergate"}', '{"cmd":"cp a file:\\\\\\/\\\\\\/{path}"}'],
    ]);
    const addresses = ['file:\\/\\/nas:8080\\/C:\\/Rivergate Family\\/x', 'sftp:\\/\\/[fe80::1]:22\\/Rivergate\\/x', 'sftp:\\/\\/pat@nas\\/Rivergate\\/x', 'file:\\/\\/\\/C:\\/Rivergate\\/tax returns', 'smb:\\/\\/nas\\/Rivergate\\/x'];
    for (const address of addresses) for (const level of [address, address.replace(/\\\//g, '\\\\\\/')]) {
      for (const a of [`see ${level} ok`, `path=${level}`, `path='${level}'`, `path: "${level}"`, `"${level}"`, `{"e":"open ${level} failed"}`]) expect(pub(a), a).not.toMatch(FOLDERS);
    }
  });

  it('what it costs and what stays: a docker volume\'s container side, a kept path, a message, a regex, the forms main leaves', () => {
    table([
      // A lone folder after a mask and a colon goes: an scp target, a PATH list's one entry, a URL's rest after main's mask.
      ['x /srv/media:/data', 'x {path}:{path}'], ['PATH=/srv/Rivergate:/opt/quillon:/bin', 'PATH={path}:{path}:/bin'],
      // What is known still shows, as on main (docs/field-reports.md, "Not masked"): a drive's leftover read as a kept
      // POSIX path, and lowercase words after an unquoted second path.
      ['/srv/x(C:/tmp/rivergate)', '{path}:/tmp/rivergate)'], ['/srv/x(C:/Rivergate family)', '{path}:{path} family)'],
    ]);
    stays([
      'docker run -v {path}:/media img', 'docker run --volume={path}:/media:ro img', 'docker run -v ~/{path}:/media:ro,z img', 'docker run -v $HOME/{path}:/media img', 'run it with `-v {path}:/media:ro`',
      'volumes:\n  - {path}:/media\n  - ~/{path}:/data:ro\n  -   $HOME/{path}:/x:z', 'PATH=/usr/local/bin:{path}:/bin', '"{path}: permission denied"', 'file:\\/\\/\\/usr\\/lib\\/x.so',
      '{path}:\\d+: runs at load', '{"e":"open {path}:\\n  at x"}', '/^unix:\\/\\/\\/(?!\\/)[^\\s?#]+$/', "x.replace(/\\/\\/172\\.17\\.0\\.1(?=[:/])/, y)", '{path}:/])/', '{path}: /x',
    ]);
    expect(pub('docker run -v /srv/media:/media img')).toBe('docker run -v {path}:/media img');
    // Glued to -v, as main's tests write docker's lines; but after a machine's mask, whatever program's -v it follows, a
    // folder is read as any other: a volume's host side is never a machine (review 1 of S113).
    table([['docker run -v$PWD/media:/y img', 'docker run -v$PWD/{path}:/y img'], ['docker run -v/srv/media:/data img', 'docker run -v{path}:/data img'],
      ['"-v$HOME/media:/y"', '"-v$HOME/{path}:/y"'], ['docker run -vD:\\Quincy Family:/data img', 'docker run -v{path}:/data img'],
      ['scp -v pat@nas:/Rivergate .', 'scp -v {user}@{host}:{path} .'], ['rsync -v pat@kitchen-box:/Rivergate .', 'rsync -v {user}@{host}:{path} .'],
      ['ssh -v pat@nas:/Rivergate x', 'ssh -v {user}@{host}:{path} x'], ['docker run -v {host}:/media img', 'docker run -v {host}:{path} img']]);
    // A written line break or tab after a mask's colon is no share's separator: the message after it stays (HB-1998),
    // unless a backslash before a name follows in its word.
    stays(['{"m":"open {path}:\\nTraceback (most recent call last)"}', '{"e":"{path}:\\nKeyError: \'a\'"}', '{"e":"failed at {path}:\\nNext step was skipped"}',
      '{path}:\\tpermission denied while saving backup.tar']);
    expect(pub('{path}:\\temp\\Rivergate ok')).toBe('{path}:{path} ok');
    table([['{"m":"open /srv/x.conf:\\nTraceback (most recent call last)"}', '{"m":"open {path}:\\nTraceback (most recent call last)"}'],
      ['{"e":"/srv/app/x.py:\\nKeyError: \'a\'"}', '{"e":"{path}:\\nKeyError: \'a\'"}']]);
    // Only a volumes: list's items: a list under another key, and a two-name container side, are read as any other.
    expect(pub('volumes:\n  - {path}:/data\nports:\n  - {path}:/data\n  - {path}:/media/x')).toBe('volumes:\n  - {path}:/data\nports:\n  - {path}:{path}\n  - {path}:{path}');
  });

  it("a path key's value on the lines below it, folded, continued, below a bare key or quoted over lines, is read as on the key's line (HB-2037, HB-2050)", () => {
    for (const br of ['\n', '\r\n']) {
      const rows: Array<[string, string]> = [
        ['path: >-\n  /srv/Rivergate\n  Family/x.pdf\nnext: 1', 'path: >-\n  {path}\n  {path}\nnext: 1'],
        ['path: /srv/photos/summer\n  vacation/Rivergate.jpg\nnext: 1', 'path: {path}\n  {path}\nnext: 1'],
        ['path: /srv/photos\n  summer vacation/x.jpg\nnext: 1', 'path: {path}\n  {path}\nnext: 1'],
        ['path: # where\n  /srv/Rivergate\n  Family\nnext: 1', 'path: # where\n  {path}\n  {path}\nnext: 1'],
        ['path:\n  {path}\n  Rivergate\nnext: 1', 'path:\n  {path}\n  {path}\nnext: 1'],
        ['path: "/srv/Rivergate\n  Family/x"\nnext: 1', 'path: "{path}\n  {path}"\nnext: 1'], ["path: '/srv/it''s\n  Rivergate'\nnext: 1", "path: '{path}\n  {path}'\nnext: 1"],
        ['path:\n  "/srv/Rivergate\n  Family/x"\nnext: 1', 'path:\n  "{path}\n  {path}"\nnext: 1'],
        // Review 1 of S107, finding 4: a first part kept on its own is judged with the rest, as on one line.
        ['path: >-\n  /tmp/rivergate\n  Family Photos/x.jpg\nnext: 1', 'path: >-\n  {path}\n  {path}\nnext: 1'],
        ['path: /tmp/rivergate\n  Family Photos/x.jpg\nnext: 1', 'path: {path}\n  {path}\nnext: 1'],
        ['path: "/tmp/rivergate\n  Family Photos/x.jpg"\nnext: 1', 'path: "{path}\n  {path}"\nnext: 1'],
        ['- path: >\n    /srv/Rivergate\n    Family\n  next: 1', '- path: >\n    {path}\n    {path}\n  next: 1'], ['"path":\n  /srv/Rivergate Family\nnext: 1', '"path":\n  {path}\nnext: 1'],
        ['path: >2\n  /srv/Rivergate\n\n  Family\n\nnext: 1', 'path: >2\n  {path}\n\n  {path}\n\nnext: 1'], ['path: >\n\t/srv/Rivergate\n\tFamily\nnext: 1', 'path: >\n\t{path}\n\t{path}\nnext: 1'],
        ['dest: >\n  C:\\Users\\jane\\Rivergate\n  Family\nnext: 1', 'dest: >\n  {path}\n  {path}\nnext: 1'], ['mount: >\n  smb://nas/Rivergate\n  Family\nnext: 1', 'mount: >\n  smb://{path}\n  {path}\nnext: 1'],
        ['path: >\n  file:///C:/Rivergate\n  Family/x.pdf\nnext: 1', 'path: >\n  file://{path}\n  {path}\nnext: 1'], ['path: ~/Rivergate\n  Family/x\nnext: 1', 'path: ~/{path}\n  {path}\nnext: 1'],
        ['path: \\/srv\\/Rivergate\n  Family\\/x\nnext: 1', 'path: {path}\n  {path}\nnext: 1'], ['source:\n  path: >\n    /srv/Rivergate\n    Family\n  other: 1', 'source:\n  path: >\n    {path}\n    {path}\n  other: 1'],
        // After the masks the passes before join to it, as on one line.
        ['path: pat@kitchen-box:/srv\n  Rivergate Family\nnext: 1', 'path: {user}@{host}:{path}\n  {path}\nnext: 1'], ['path: /srv/x (C:/Rivergate)\n  Family Name\nnext: 1', 'path: {path}:{path})\n  {path}\nnext: 1'],
      ];
      table(rows.map(([a, b]) => [a.replace(/\n/g, br), b.replace(/\n/g, br)] as [string, string]));
    }
    // What stays: prose under a label, a relative list under `|`, each line under `|` as the rules read it, a key over
    // a key, lowercase words after a masked path (as on one line), a kept value, a trace under a kept head.
    stays(['Location:\n  Kitchen tablet, the web app\nnext: 1', 'path: |\n  dist/\n  coverage/\nnext: 1', 'PYTHONPATH: |\n  /usr/lib/python3\n  {path}\nnext: 1',
      'source:\n  data: {path}\nnext: 1', 'path: {path}\n  family photos\nnext: 1', 'path: >-\n  /tmp/rivergate\n  Family\nnext: 1', 'path: >\n  /usr/lib/python3\n  /usr/lib/x\nnext: 1',
      'file: /tmp/x.log\n  at run ({path}:1:2)\nnext: 1', 'file: {path}:1:2)\n  Next Line\nnext: 1', 'source: # where\n  my phone\nnext: 1', 'Source: {path}\n  more text here\nnext: 1',
      'notes: >\n  /srv/Rivergate\n  Family\nnext: 1'.replace('/srv/Rivergate', '{path}'), 'path: "{path}"\n  Family\nnext: 1', 'path: >x\n  {path}\n  Family\nnext: 1']);
    // A value with no line below it is the rules' (review 1 of S113): after a machine's, an address's, a name's or a credential's mask too.
    for (const [a, b] of [['target: pat@kitchen-box Kitchen Tablet', 'target: {user}@{host} Kitchen Tablet'], ['Location: 10.0.0.5 Front Door', 'Location: {private-ip} Front Door'],
      ['path: *** Jane Smith\nnext: 1', 'path: *** Jane Smith\nnext: 1'], ['location: {name} Office', 'location: {name} Office']] as const) expect(pub(a), a).toBe(b);
    // A value read to the cap (4,096 characters) loses the rest too; the next key stays.
    const long = 'path: >\n  {path}\n' + '  Rivergate/Family\n'.repeat(400) + 'next: 1';
    expect(pub(long)).toBe('path: >\n  {path}\n' + '  {path}\n'.repeat(400) + 'next: 1');
  });

  it('a share or a home inside a path the rules kept is masked when its machine or user is masked too (release review C of wave 13, F1)', () => {
    const named = { ...ctx, names: ['Finny'] };
    for (const [a, b] of [['/v1/x(\\\\kitchen-box\\Rivergate Family) ok', '/v1/x({path}) ok'], ['/v1/x(~pat/Rivergate Family) ok', '/v1/x({path}) ok'], ['/v1/x(~pat/x.pdf)', '/v1/x({path})'],
      ['/v1/x(\\\\kitchen-box\\c$\\Rivergate)', '/v1/x({path})'], ['/v1/x(\\\\Finny\\Rivergate)', '/v1/x({path})'], ['see \\\\{private-ip}\\Rivergate\\x and', 'see {path} and'],
      ['see ~{user}/Rivergate and', 'see {path} and']] as const) {
      const v = redactForView(a, named);
      expect(v, a).toBe(b);
      expect(onlyMasks(redactForPublic(a, named), v), a).toBe(true);
    }
    // A machine's mask with no folder after it stays.
    stays(['\\\\{host}\\ x', 'see \\\\{host}\\']);
  });

  it("a log's line below a path key's value is no more of it: the value ends at a line that starts like a log's, or that names alone reach and do not take whole (release review C of wave 13, F2)", () => {
    for (const br of ['\n', '\r\n']) {
      stays(["path: {path}\n  KeyError: 'a'\nnext: 1", 'file: {path}\n    Traceback (most recent call last)\nnext: 1', 'file: {path}\n    Permission denied while saving\nnext: 1',
        'mount: {path}\n  Options: rw,relatime\nnext: 1', 'resource: {path}\n  Kitchen Tablet notes\nnext: 1', 'file: {path}\n  failed to write y.log\nnext: 1',
        'path: {path}\n  Error: cannot open y.pdf\nnext: 1', 'path: {path}\n  ERROR open x.pdf\nnext: 1', 'path: >\n  {path}\n  [warn] x.pdf\nnext: 1',
        'file: {path}\n  No such file or directory x.pdf\nnext: 1'].map((s) => s.replace(/\n/g, br)));
      table([["path: /srv/media\n  KeyError: 'a'\nnext: 1", "path: {path}\n  KeyError: 'a'\nnext: 1"],
        // Names that take the line whole are more of it, as on the key's line; a line they reach and stop in is not.
        ['path: {path}\n  Kitchen Tablet\nnext: 1', 'path: {path}\n  {path}\nnext: 1'], ['path: {path}\n  Rivergate\n  Kitchen notes\nnext: 1', 'path: {path}\n  {path}\n  Kitchen notes\nnext: 1'],
        ['path: >-\n  /srv/Rivergate\n  Family\n  Error: x.pdf\nnext: 1', 'path: >-\n  {path}\n  {path}\n  Error: x.pdf\nnext: 1']]
        .map(([a, b]) => [a!.replace(/\n/g, br), b!.replace(/\n/g, br)] as [string, string]));
    }
  });

  it("a written line break or tab ends what is read after a mask's colon: the log's message after it stays (release review C of wave 13, F3)", () => {
    table([
      ['{"e":"/srv/media:/x\\nKeyError: \'a\'"}', '{"e":"{path}:{path}\\nKeyError: \'a\'"}'], ['open /srv/media:/x\\nKeyError: \'a\'', 'open {path}:{path}\\nKeyError: \'a\''],
      ['{"msg":"copy /srv/media:/data\\nnext step skipped"}', '{"msg":"copy {path}:{path}\\nnext step skipped"}'], ['{"e":"{path}:/x\\tpermission denied"}', '{"e":"{path}:{path}\\tpermission denied"}'],
    ]);
    // Inside a kept route, and a level down: a second read is main's rules' alone, which read `/v1/x({path}…` as more of
    // the route and `{path}\\nKeyError` as one path, as they do on main.
    expect(pub('{"e":"/v1/x(C:/Rivergate\\nKeyError: \'a\'"}')).toBe('{"e":"/v1/x({path}\\nKeyError: \'a\'"}');
    expect(pub('{"log":"{\\"e\\":\\"{path}:/x\\\\nKeyError\\"}"}')).toBe('{"log":"{\\"e\\":\\"{path}:{path}\\\\nKeyError\\"}"}');
    // Written as a backslash folder's separator is, it is a folder's start: `\temp` beside `\Rivergate`.
    expect(pub('{path}:\\temp\\Rivergate ok')).toBe('{path}:{path} ok');
    expect(pub('/v1/x(C:\\temp\\Rivergate\\nKeyError ok')).toBe('/v1/x({path} ok');
  });

  it('never takes the backslash of an escaped quote, nor part of a run of backslashes, so a JSON line stays JSON (release review C of wave 13, F4)', () => {
    const rows = [
      ['{"m":"run \\"docker run -v /srv/media:/data\\" now"}', '{"m":"run \\"docker run -v {path}:/data\\" now"}'], ['{"m":"see /v1/x(C:\\\\a\\" ok"}', '{"m":"see /v1/x({path}\\" ok"}'],
      ['{"cmd":"open pat@kitchen-box:/notes\\" x"}', '{"cmd":"open {user}@{host}:{path}\\" x"}'], ['{"m":"see /v1/x(C:\\\\a permission denied\\" ok"}', '{"m":"see /v1/x({path} permission denied\\" ok"}'],
    ] as const;
    // A second read of a kept route's mask is main's rules' (`/v1/x({path}\\"` reads as more of the route, as on main).
    for (const [a, b] of rows) { expect(pub(a), a).toBe(b); expect(() => JSON.parse(b), b).not.toThrow(); }
  });

  it("reads a quoted value only to a close inside the string around it, never from a closing quote: no JSON field is joined to the next (release review C of wave 13, F5)", () => {
    const rows = [
      ['{"cfg0":"\\"{path}:/data","target1":"/usr/lib/x.so\\" run"}', '{"cfg0":"\\"{path}:{path}","target1":"/usr/lib/x.so\\" run"}'],
      ['{"a":"\'{path}:/x","b":"y\'"}', '{"a":"\'{path}:{path}","b":"y\'"}'], ['{"a":"`{path}:/x","b":"y`"}', '{"a":"`{path}:{path}","b":"y`"}'],
    ] as const;
    table([...rows, ["say 'a'{path}:/x and 'b' ok", "say 'a'{path}:{path} and 'b' ok"]]);
    for (const [a, b] of rows) expect(Object.keys(JSON.parse(b)), a).toEqual(Object.keys(JSON.parse(a)));
  });

  it("keeps a JSON line JSON, with every key, wherever main's view of it is (release review C of wave 13, F4 and F5)", () => {
    const pieces = ['/srv/media', '/srv/Rivergate', '/home/pat/x.log', '/srv/media:/data', '{path}:/x', 'pat@kitchen-box:/notes', '/v1/x(C:\\a', 'C:\\Users\\Jane\\x', '/usr/lib/x.so',
      '/data', ':/data', ':', '/', '"', "'", '`', '\\', '\n', '\t', ' ', ' ', 'failed', "KeyError: 'a'", 'Traceback (x)', 'docker run -v ', 'see ', 'ok', 'smb://nas/Rivergate', '(', ')', '[', ']', '{', '}'];
    let seed = 1213;
    const next = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return (t ^ (t >>> 14)) >>> 0; };
    for (let n = 0; n < 1500; n++) {
      const obj: Record<string, string> = {};
      for (let k = 1 + (next() % 4); k > 0; k--) { let v = ''; for (let p = 1 + (next() % 8); p > 0; p--) v += pieces[next() % pieces.length]; obj[`k${k}`] = v; }
      let s = JSON.stringify(obj);
      if (next() % 3 === 0) s = JSON.stringify({ log: s, n: 1 });
      const kept = redactForPublic(s, ctx), main = maskCredentialLayouts(kept);
      let parsed: object;
      try { parsed = JSON.parse(main) as object; } catch { continue; }
      const view = redactForView(s, ctx);
      expect(() => JSON.parse(view), `${s} -> ${view}`).not.toThrow();
      expect(Object.keys(JSON.parse(view) as object), `${s} -> ${view}`).toEqual(Object.keys(parsed));
    }
  });

  it('runs after the credential pass, on what it gave, and adds only {path}', () => {
    // Before it, the credential pass would read this pass's masks: `PASSWORD= {path}:{path}) plum`.
    expect(pub('PASSWORD= /srv/x(C:/Rivergate) plum')).toBe('PASSWORD= ***) plum');
    for (const a of ['PASSWORD= /srv/x(C:/Rivergate) plum', 'token = /srv/x(C:/Rivergate Family) and /v1/x(c:/rivergate)', '--password /srv/x(smb://nas/Rivergate) ok']) {
      const kept = redactForPublic(a, ctx);
      expect(onlyMasks(maskCredentialLayouts(kept), lastPass(kept)), a).toBe(true);
    }
  });

  it('only writes {path}: what it gives is what it was given with stretches made {path}, every line break and mask kept', () => {
    const pieces = ['{path}', '***', '***}', '{host}', '{private-ip}', '{user}@', ']', ':', '/', '//', '\\', '\\\\', '\\/', '\\\\\\/', 'C:', 'c:', 'smb:', 'file:',
      'file:\\/\\/', 'sftp:\\/\\/', '~', '$HOME', '${HOME}', '%APPDATA%', '\\\\nas', '~jane', '/srv', '/tmp', '/v1', '/usr/lib', '.npm', 'x', 'Rivergate', 'Family',
      'tax returns', ' ', '  ', '\t', '\n', '\r\n', '\\n', '"', "'", '`', '\\"', '(', ')', '[', '{', '}', ',', '-v ', '--volume=', 'volumes:\n  - ', '- ', ':ro',
      'path: ', 'PATH=', 'x.pdf', '.', '*', '[fe80::1]', ':22', ':8080', '@', 'password=', 'PASSWORD= ', '>-', '|', '\n  ', '\r\n    ', '\n\t', 'path:', 'dest: >',
      'source:', 'Location:', '"path":', '#'];
    let seed = 2026;
    const next = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return (t ^ (t >>> 14)) >>> 0; };
    for (let n = 0; n < 4000; n++) {
      let s = '';
      for (let k = 2 + (next() % 15); k > 0; k--) s += pieces[next() % pieces.length];
      // What the pass is given as a draft leaves (the credential pass's text), from the text and from main's masking of it.
      for (const given of [s, redactForPublic(s, ctx)]) {
        const before = maskCredentialLayouts(given);
        expect(onlyMasks(before, lastPass(given)), `${JSON.stringify(given)} -> ${JSON.stringify(lastPass(given))}`).toBe(true);
      }
    }
  });

  describe('takes time in step with the text', () => {
    // The last passes alone, CPU time, 60,000 against 960,000 characters, the best of three: 16 times the text, a bound
    // of 32 times, which time in step with the text (16) passes and n^1.5 (64) or n^2 (256) does not (review 1 of S113).
    const scales = (f: (n: number) => string) => {
      const small = f(60_000), large = f(960_000);
      let a = Infinity, b = Infinity;
      for (let round = 0; round < 3 && !(b < 32 * Math.max(a, 2) + 20); round++) {
        a = Math.min(a, cpuMs(() => lastPass(small)));
        b = Math.min(b, cpuMs(() => lastPass(large)));
      }
      expect(b).toBeLessThan(32 * Math.max(a, 2) + 20);
    };
    const rep = (u: string, n: number) => u.repeat(Math.ceil(n / u.length)).slice(0, n);
    for (const [name, f] of [
      // Each kept lead in a chain is read once: a scan that read again inside its own kept paths was quadratic (review 1 of S107).
      ['kept home leads chained, a drive at the end', (n: number) => '/tmp/a' + rep('(~/.b', n) + '(c:/rivergate'], ['kept settings chained', (n: number) => '/tmp/a' + rep('($HOME/.b', n) + '(c:/rivergate'],
      ['kept file URLs chained', (n: number) => '/tmp/a' + rep('(file:///tmp/b', n) + '(c:/rivergate'], ['drives in a kept route', (n: number) => '/v1/x' + rep('(C:/a', n)],
      ['shares chained', (n: number) => '/tmp/a' + rep('(smb://a', n)], ['a lead with no space', (n: number) => rep('~/.b(c: x ', n)],
      // A's leftovers, glued, spaced, quoted and never closed, after a cut mask, in a chain of colons.
      ...['{path}:/a ', '{path}:/a(', 'x ***}:/a ', '"{path}:/a b', '{path}:/a:', '`{path}:/a', "'{path}:/a", '\\"{path}:/a', '{path}:\\\\\\a', '{path}C:/a', '-v {path}:/a ']
        .map((u) => [`a run of ${JSON.stringify(u)}`, (n: number) => rep(u, n)] as const),
      // C's addresses, bare and quoted, one long run of colons and brackets, backslashes after a scheme.
      ...['file:\\/\\/a ', "'file:\\/\\/a b", '"file:\\/\\/a', 'C:'].map((u) => [`a run of ${JSON.stringify(u)}`, (n: number) => rep(u, n)] as const),
      ['one address of colons and brackets', (n: number) => 'file:\\/\\/' + rep(':[', n)], ['backslashes after a scheme', (n: number) => 'file:' + rep('\\', n)],
      ['escaped slashes a level down', (n: number) => 'file:' + rep('\\\\\\/', n)],
      // Docker's list: many items, and one long line of masks after an item's dash.
      ['volumes items', (n: number) => 'volumes:\n' + rep('  - {path}:/a\n', n)], ['one volumes item line', (n: number) => 'volumes:\n  - ' + rep('{path}:/a ', n)],
      ['spaces after a leftover', (n: number) => '{path}:/a' + rep(' ', n)], ['masks alone', (n: number) => rep('{path}', n)], ['stars', (n: number) => rep('*', n) + ':/a'],
      // A path key's value below it: many keys, one key over many lines, keys nested ever deeper, quotes never closed.
      ['path keys folded', (n: number) => rep('path: >\n  /srv/a\n  B/c\n', n)], ['one path key over many lines', (n: number) => 'path: >\n  {path}\n' + rep('  a/b\n', n)],
      ['one path key over many words', (n: number) => 'path: >\n  {path}\n' + rep('  Ab\n', n)], ['path keys nested', (n: number) => rep('path:\n x: {path}\n', n)],
      ['path keys deeper and deeper', (n: number) => Array.from({ length: Math.ceil(n / 60) }, (_, k) => `${' '.repeat(k % 50)}path: >\n${' '.repeat(k % 50 + 1)}{path} A/b\n`).join('').slice(0, n)],
      ['quoted path keys never closed', (n: number) => rep('path: "/srv/a\n  b\n', n)], ['one quoted path key never closed', (n: number) => 'path: "/srv/a\n' + rep('  b\n', n)],
      ['bare path keys over blank lines', (n: number) => rep('path:\n\n\n', n)], ['one path key, its lines no spaces', (n: number) => 'path: >\n  {path}\n  ' + rep('a/', n)],
      // Review 1 of S113: a key's name over a long line (PATH_FIELD backtracked over it), escaped addresses whose run
      // is a regex's (each start read the run again), quoted keys nested or in a staircase (read to the next lines
      // before the close on the key's line was seen), and the review's other rows.
      ['a line of hyphens', (n: number) => rep('-', n)], ['a line of underscores', (n: number) => rep('_', n)], ['a-a-a', (n: number) => rep('a-', n)],
      ['lines of underscores', (n: number) => rep(rep('_', 20000) + '\n', n)], ['addresses in one run to a slash', (n: number) => rep('file:\\/\\/a:', n) + '/'],
      ['addresses spaced to a slash word', (n: number) => rep('file:\\/\\/a ', n) + 'x/'], ['addresses in brackets to a regex escape', (n: number) => rep('(file:\\/\\/a', n) + '\\d'],
      ['quoted path keys nested', (n: number) => { let t = '', i = 0; while (t.length < n) { t += ' '.repeat(i) + 'path: "/a"\n'; i++; } return t; }],
      ['quoted path keys in a staircase', (n: number) => { const k = Math.floor(Math.sqrt(n / 2)); let t = ''; for (let i = 0; i < k; i++) t += ' '.repeat(i) + 'path: "/a"\n'; while (t.length < n) t += ' '.repeat(k) + 'x\n'; return t; }],
      ['unclosed quotes and leftovers', (n: number) => rep('"{path}:/a b ', n)], ['kept file URLs opened', (n: number) => rep('file:///usr/lib/x(', n)],
      ['stars after a leftover', (n: number) => '{path}:/' + rep('*', n)], ['cut masks and stars', (n: number) => rep('***}:/a*', n)],
      ['a long container side', (n: number) => '-v {path}:/' + rep('a', n) + ':x'], ['path keys on one line', (n: number) => rep('path: /srv/a\n', n)],
      ['one key over many folded lines', (n: number) => 'path: >-\n' + rep('  /srv/a\n', n)], ['bare keys over many blank lines', (n: number) => rep('path:\n' + '\n'.repeat(50), n)],
      ['an address of bracketed colons', (n: number) => 'see sftp:\\/\\/' + rep('[::', n) + ' ok'], ['escaped addresses', (n: number) => rep('x sftp:\\/\\/[fe80::1]:22\\/R\\/x ', n)],
      ['drives with no name in a route', (n: number) => '/v1/' + rep('(C:', n)], ['drives with no slash in a route', (n: number) => '/v1/x' + rep('(c:a', n)],
      ['soft homes and drives', (n: number) => rep('~/.b(c:', n)], ['quotes of every kind', (n: number) => rep(`"'{path}:/a \``, n)], ['shares in a route', (n: number) => '/v1/x' + rep('(\\\\nas', n)],
      ['written escapes after a mask', (n: number) => rep('{path}:\\nab ', n)], ['a written escape before a long word', (n: number) => '{path}:\\t' + rep('a', n)],
      ['glued volumes', (n: number) => rep('-v{path}:/a ', n)], ['machines after -v', (n: number) => rep('scp -v {user}@{host}:/a ', n)],
      // Release review C of wave 13: masked shares and homes in a route, written breaks in one read, runs of backslashes
      // before a quote, quotes a level down that never close inside their string, closing quotes before masks, and a
      // path key's lines that start like a log's or that names reach and stop in.
      ['masked shares in a route', (n: number) => '/v1/x(' + rep('\\\\{host}\\a ', n)], ['masked homes in a route', (n: number) => '/v1/x(' + rep('~{user}/a ', n)],
      ['written breaks in one read', (n: number) => '{path}:/x' + rep('\\na', n)], ['written breaks beside backslash folders', (n: number) => '{path}:\\temp' + rep('\\ab\\nc', n)],
      ['a run of backslashes before a quote', (n: number) => '{path}:/x' + rep('\\', n) + '"'], ['escaped quotes after leftovers', (n: number) => rep('{path}:/x\\\\\\" ', n)],
      ['quotes a level down never closed', (n: number) => '"' + rep('\\"{path}:/a ', n)], ['single quotes before double ones', (n: number) => rep("'{path}:/x \"", n)],
      ['closing quotes before masks', (n: number) => rep("'a'{path}:/x ", n)], ['log lines under path keys', (n: number) => rep('path: {path}\n  KeyError: a\n', n)],
      ['one path key over lines names stop in', (n: number) => 'path: {path}\n  Rivergate\n  ' + rep('Kitchen ', n) + 'notes\n'],
      ['escaped quotes after words in a route', (n: number) => '/v1/x(C:\\a ' + rep('x\\" ', n)],
      // Re-check of release review C: a long first word of brackets or stops on a path key's line below (startsLikeLog
      // trimmed it with a regex that read the run again from each of its characters).
      ...[')', '.', ':', ']', '!', '('].map((u) => [`a path key's line of ${JSON.stringify(u)}`, (n: number) => 'path: /srv/x\n  ' + rep(u, n) + 'a'] as const),
    ] as const) it(name, () => scales(f));
  });
});
