import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { fixtureShell } from './helpers/scriptEnv.js';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeProvider } from '../src/providers/provider.js';
import { ARGV_SAFE_B64, writeFileInAgent } from '../src/orchestrator/files/snapshots.js';

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

/** The real write commands, confined to a temp HOME and an explicit tool PATH. */
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'hb-core-write-')); homes.push(home);
  const shell = fixtureShell(home, ['sh', 'base64', 'mv', 'cat', 'sha256sum', 'wc', 'cut', 'rm']);
  const run = (argv: string[], input?: Buffer) => {
    const res = spawnSync(argv[0]!, argv.slice(1), { ...shell, input, encoding: 'utf8' });
    if (res.error) throw res.error;
    return { code: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
  };
  const provider = {
    execShell: async (_ref: string, script: string) => run(['sh', '-c', script]),
    execShellOnVolume: async (_ref: string, script: string) => run(['sh', '-c', script]),
    // A one-shot shell is PID 1 each time. Model its repeated PID rather than
    // the test host's unrelated PID; a crash can leave its .part-1 behind.
    files: { writeToVolume: async (_ref: string, argv: string[], input: Buffer) => run(argv.map(arg => arg.replaceAll('$$', '1')), input) },
  } as unknown as RuntimeProvider;
  return { home, provider };
}

describe('atomic core-file replacement', () => {
  for (const large of [false, true]) {
    const content = large ? 'memory\n'.repeat(ARGV_SAFE_B64 / 4) : 'new memory\n';
    it((large ? 'large' : 'small') + ' writes refuse a directory instead of placing the staging file inside it', async () => {
      const { home, provider } = fixture();
      const destination = join(home, 'MEMORY.md'); mkdirSync(destination);
      const result = await writeFileInAgent(provider, 'fixture', destination, Buffer.from(content).toString('base64'));
      expect(result.code).not.toBe(0);
      expect(readdirSync(destination)).toEqual([]);
    });

    it((large ? 'large' : 'small') + ' writes replace a symlink without following its directory target', async () => {
      const { home, provider } = fixture();
      const directory = join(home, 'notes'); mkdirSync(directory);
      const destination = join(home, 'MEMORY.md'); symlinkSync(directory, destination);
      const result = await writeFileInAgent(provider, 'fixture', destination, Buffer.from(content).toString('base64'));
      expect(result.code).toBe(0);
      expect(readdirSync(directory)).toEqual([]);
      expect(readFileSync(destination, 'utf8')).toBe(content);
    });

    for (const hardlink of [false, true]) {
      it((large ? 'large' : 'small') + ' writes do not overwrite another core file through a stale ' + (hardlink ? 'hardlink' : 'symlink') + ' staging name', async () => {
        const { home, provider } = fixture();
        const destination = join(home, 'MEMORY.md'), other = join(home, 'AGENTS.md');
        writeFileSync(other, 'Keep these instructions');
        writeFileSync(destination, 'Old memory');
        const stale = destination + (large ? '.part-1' : '.tmp');
        if (hardlink) linkSync(other, stale); else symlinkSync(other, stale);
        const result = await writeFileInAgent(provider, 'fixture', destination, Buffer.from(content).toString('base64'));
        expect(result.code).toBe(0);
        expect(readFileSync(other, 'utf8')).toBe('Keep these instructions');
        expect(readFileSync(destination, 'utf8')).toBe(content);
      });
    }

    it((large ? 'large' : 'small') + ' refuses a same-length in-place change before publication', async () => {
      const { home, provider } = fixture();
      const destination = join(home, 'MEMORY.md');
      const mv = join(home, 'bin', 'mv');
      rmSync(mv);
      writeFileSync(mv, '#!/bin/sh\nprintf X 1<> "$3"\nexec /usr/bin/mv "$@"\n', { mode: 0o700 });
      const result = await writeFileInAgent(provider, 'fixture', destination, Buffer.from(content).toString('base64'));
      expect(readFileSync(destination, 'utf8')).toBe('X' + content.slice(1));
      expect(result.code).not.toBe(0);
    });

    it((large ? 'large' : 'small') + ' acknowledges a guarded save of the requested bytes', async () => {
      const { home, provider } = fixture();
      const destination = join(home, 'MEMORY.md');
      writeFileSync(destination, 'Old memory');
      const guard = { sha256: createHash('sha256').update('Old memory').digest('hex') };
      const result = await writeFileInAgent(provider, 'fixture', destination, Buffer.from(content).toString('base64'), {}, guard);
      expect(result.code, result.stderr).toBe(0);
      expect(readFileSync(destination, 'utf8')).toBe(content);
    });

    it.each(['a file', 'a link that leads nowhere'])((large ? 'large' : 'small') + ' guarded saves over nothing refuse %s that came since', async found => {
      const { home, provider } = fixture();
      const destination = join(home, 'MEMORY.md');
      const save = () => writeFileInAgent(provider, 'fixture', destination, Buffer.from(content).toString('base64'), {}, { sha256: null });
      if (found === 'a file') writeFileSync(destination, 'New memory'); else symlinkSync(join(home, 'gone'), destination);
      const refused = await save();
      expect([refused.code, refused.stderr.trim()]).toEqual([3, 'it changed meanwhile']);
      if (found === 'a file') expect(readFileSync(destination, 'utf8')).toBe('New memory');
      expect(readdirSync(home).sort()).toEqual(['MEMORY.md', 'bin']);
      rmSync(destination);
      expect((await save()).code).toBe(0);
      expect(readFileSync(destination, 'utf8')).toBe(content);
    });

    it.each([false, true])((large ? 'large' : 'small') + ' verifies publication even if rename reports success (guarded: %s)', async guarded => {
      const { home, provider } = fixture();
      const destination = join(home, 'MEMORY.md');
      writeFileSync(destination, 'Old memory');
      // Model a lost publication without racing a process or changing any external path.
      const mv = join(home, 'bin', 'mv');
      rmSync(mv);
      writeFileSync(mv, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const guard = guarded ? { sha256: createHash('sha256').update('Old memory').digest('hex') } : undefined;
      const result = await writeFileInAgent(provider, 'fixture', destination, Buffer.from(content).toString('base64'), {}, guard);
      expect(readFileSync(destination, 'utf8')).toBe('Old memory');
      expect(result.code).not.toBe(0);
      expect(readdirSync(home).sort()).toEqual(['MEMORY.md', 'bin']);
    });

    it((large ? 'large' : 'small') + ' failed writes preserve the destination and remove only their own staging file', async () => {
      const { home, provider } = fixture();
      const destination = join(home, 'MEMORY.md');
      writeFileSync(destination, 'Old memory');
      const tool = join(home, 'bin', large ? 'cat' : 'base64');
      rmSync(tool);
      writeFileSync(tool, '#!/bin/sh\nprintf partial\n/usr/bin/cat > /dev/null\nexit 1\n', { mode: 0o755 });
      const result = await writeFileInAgent(provider, 'fixture', destination, Buffer.from(content).toString('base64'));
      expect(result.code).not.toBe(0);
      expect(readFileSync(destination, 'utf8')).toBe('Old memory');
      expect(readdirSync(home).sort()).toEqual(['MEMORY.md', 'bin']);
    });
  }
});

describe('big files are written on stdin, not in one shell argument (night review)', () => {
  it('a 150 KB MEMORY.md goes through the volume write; a small one through the shell', async () => {
    const { MockProvider } = await import('../src/providers/mockProvider.js');
    const { workspacePath } = await import('../src/orchestrator/files/snapshots.js');
    const provider = new MockProvider();
    const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} });
    await provider.start(runtimeRef);
    // A restore's, Finish's and Revert's write of a core file (putSnapshotFile) is this one.
    const write = async (name: string, text: string) =>
      expect((await writeFileInAgent(provider, runtimeRef, workspacePath('kitchen', name), Buffer.from(text, 'utf8').toString('base64'))).code).toBe(0);
    const big = 'x'.repeat(150_000);
    await write('MEMORY.md', big);
    expect(provider.written).toHaveLength(1);
    expect(provider.written[0]!.bytes.toString('utf8')).toBe(big);
    expect(provider.written[0]!.argv.at(-2)).toBe('/home/node/.openclaw/agents/kitchen/agent/MEMORY.md');
    const before = provider.written.length;
    await write('SOUL.md', 'small');
    expect(provider.written.length).toBe(before);
    expect(provider.execLog.some((c) => String(c).includes('base64 -d'))).toBe(true);
  });
});
