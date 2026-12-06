/**
 * The Runtime tab's capability list is probed from the image, never
 * hand-maintained — these tests pin the probe's parsing and caching against
 * a stub docker, so the list stays truthful without needing docker in CI.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { probeImageCapabilities } from '../src/orchestrator/machines/runtimeCaps.js';

/** A stub docker: `image inspect` prints the id in its folder's `id` file; `run` prints `body`. */
function stubDocker(body: string, id = 'sha256:0123456789abcdef'): string {
  const dir = mkdtempSync(join(tmpdir(), 'acl-capsdocker-'));
  const bin = join(dir, 'docker');
  writeFileSync(join(dir, 'id'), id);
  writeFileSync(join(dir, 'body'), body);
  writeFileSync(bin, `#!/usr/bin/env bash\nd="$(dirname "$0")"\nif [ "$1" = image ]; then cat "$d/id"; echo; else cat "$d/body"; echo; fi\n`, { mode: 0o755 });
  return bin;
}

describe('probeImageCapabilities', () => {
  it('parses tool versions and reports deliberately-absent binaries', async () => {
    const docker = stubDocker([
      'openclaw=OpenClaw 2026.7.1-2 (0790d9f)',
      'claude-code=2.1.224 (Claude Code)',
      'node=v22.16.0',
      'python=Python 3.11.2',
      'git=git version 2.39.5',
      'gog=v0.22.0 (9738b31)',
      'have=ffmpeg', // pretend ffmpeg exists → must NOT be listed missing
    ].join('\n'));

    const caps = await probeImageCapabilities('test-image-a:1', { docker });
    expect(caps.tools.openclaw).toBe('OpenClaw 2026.7.1-2 (0790d9f)');
    expect(caps.tools.gog).toBe('v0.22.0 (9738b31)');
    expect(caps.missing).toEqual(['whisper', 'chromium']); // ffmpeg present
  });

  it('omits tools whose probe printed nothing, and caches per image', async () => {
    const docker = stubDocker(['openclaw=OpenClaw X', 'claude-code=', 'node=v22'].join('\n'));
    const caps = await probeImageCapabilities('test-image-b:1', { docker });
    expect(caps.tools['claude-code']).toBeUndefined(); // empty = not present
    expect(caps.tools.node).toBe('v22');

    // Cached: a second call for the same image runs no probe.
    writeFileSync(join(dirname(docker), 'body'), 'openclaw=SHOULD NOT BE PROBED');
    const caps2 = await probeImageCapabilities('test-image-b:1', { docker });
    expect(caps2).toBe(caps);
  });

  it('a probe that times out has its container removed, not left running on the daemon (review, 2026-10-22)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acl-capsdocker-'));
    const bin = join(dir, 'docker');
    // `run` hangs (a version command that never returns); every call is logged.
    writeFileSync(bin, `#!/usr/bin/env bash\necho "$*" >> "$(dirname "$0")/log"\nif [ "$1" = image ]; then echo sha256:3333333333333333; elif [ "$1" = run ]; then exec sleep 30; fi\n`, { mode: 0o755 });
    await expect(probeImageCapabilities('test-image-d:1', { docker: bin, timeoutMs: 300 })).rejects.toThrow();
    const log = readFileSync(join(dir, 'log'), 'utf8').trim().split('\n');
    const run = log.find((l) => l.startsWith('run '))!;
    const name = /--name (hatchabot-caps-[0-9a-f]+)/.exec(run)?.[1];
    expect(name).toBeTruthy();
    expect(log).toContain(`rm -f ${name}`);
  });

  it('the probe container has no network, bounded memory and processes, and no capabilities (HB-0079)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acl-capsdocker-'));
    const bin = join(dir, 'docker');
    writeFileSync(bin, `#!/usr/bin/env bash\nfor a in "$@"; do echo "$a"; done >> "$(dirname "$0")/args"\nif [ "$1" = image ]; then echo sha256:4444444444444444; else echo node=v22; fi\n`, { mode: 0o755 });
    await probeImageCapabilities('test-image-e:1', { docker: bin });
    const args = readFileSync(join(dir, 'args'), 'utf8').split('\n');
    const run = args.slice(args.indexOf('run'), args.lastIndexOf('test-image-e:1'));
    const pair = (flag: string) => run[run.indexOf(flag) + 1];
    expect(pair('--network')).toBe('none');
    expect(pair('--memory')).toBe('256m');
    expect(pair('--pids-limit')).toBe('64');
    expect(pair('--cap-drop')).toBe('ALL');
    expect(pair('--security-opt')).toBe('no-new-privileges');
  });

  it('asks docker exactly this, in this order: the id, then the probe, and on a failure its removal (pinned before it moved into src/providers/, HB-1629)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acl-capsdocker-'));
    const bin = join(dir, 'docker');
    // One line per call, each word on its own line within it: the script's newlines are words' own.
    writeFileSync(bin, `#!/usr/bin/env bash\nprintf '%s\\0' "$@" >> "$(dirname "$0")/calls"; printf '\\n' >> "$(dirname "$0")/calls"\nif [ "$1" = image ]; then echo sha256:5555555555555555; elif [ "$1" = run ]; then exit 3; fi\n`, { mode: 0o755 });
    await expect(probeImageCapabilities('test-image-g:1', { docker: bin })).rejects.toThrow();
    const calls = readFileSync(join(dir, 'calls'), 'utf8').split('\0\n').filter(Boolean).map((c) => c.split('\0'));
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual(['image', 'inspect', '--format', '{{.Id}}', 'test-image-g:1']);
    const name = calls[1]![3]!;
    expect(name).toMatch(/^hatchabot-caps-[0-9a-f]{12}$/);
    expect(calls[1]!.slice(0, 18)).toEqual(['run', '--rm', '--name', name, '--network', 'none', '--memory', '256m', '--pids-limit', '64', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--entrypoint', 'bash', 'test-image-g:1', '-c']);
    expect(calls[1]![18]).toMatch(/^printf '%s=' "openclaw"; \(openclaw --version 2>\/dev\/null \| head -1\) <\/dev\/null \| head -1; echo\n[\s\S]*\ntrue$/);
    expect(calls[1]).toHaveLength(19);
    expect(calls[2]).toEqual(['rm', '-f', name]);
  });

  it('callers asking at once for an image not yet probed share one probe container; a failed one is not kept (HB-1020)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acl-capsdocker-'));
    const bin = join(dir, 'docker');
    // `run` takes a moment, logs itself, and fails while a "fail" file is there.
    writeFileSync(bin, `#!/usr/bin/env bash\nd="$(dirname "$0")"\nif [ "$1" = image ]; then echo sha256:5555555555555555; exit 0; fi\n[ "$1" = run ] && echo run >> "$d/log"\nsleep 0.3\n[ -e "$d/fail" ] && exit 1\necho node=v22\n`, { mode: 0o755 });
    const runs = () => readFileSync(join(dir, 'log'), 'utf8').trim().split('\n').length;
    writeFileSync(join(dir, 'fail'), '');
    const failed = await Promise.allSettled(Array.from({ length: 3 }, () => probeImageCapabilities('test-image-f:1', { docker: bin })));
    expect(failed.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(runs()).toBe(1);
    rmSync(join(dir, 'fail'));
    const all = await Promise.all(Array.from({ length: 6 }, () => probeImageCapabilities('test-image-f:1', { docker: bin })));
    expect(runs()).toBe(2);
    for (const caps of all) expect(caps).toBe(all[0]);
    expect(all[0]!.tools.node).toBe('v22');
  });

  it('a tag rebuilt onto another image is probed again, not answered from the cache (#124)', async () => {
    const docker = stubDocker('openclaw=OpenClaw 1\nnode=v22', 'sha256:1111111111111111');
    expect((await probeImageCapabilities('test-image-c:1', { docker })).tools.openclaw).toBe('OpenClaw 1');
    writeFileSync(join(dirname(docker), 'id'), 'sha256:2222222222222222');
    writeFileSync(join(dirname(docker), 'body'), 'openclaw=OpenClaw 2\nnode=v22\nhave=ffmpeg');
    const again = await probeImageCapabilities('test-image-c:1', { docker });
    expect(again.tools.openclaw).toBe('OpenClaw 2');
    expect(again.missing).not.toContain('ffmpeg');
  });
});
