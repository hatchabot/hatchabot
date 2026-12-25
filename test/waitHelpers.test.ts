import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exited, groupExited } from './helpers/heldStep.js';
import { fixtureBin, scriptEnv, systemTool } from './helpers/scriptEnv.js';
import { until } from './helpers/until.js';

describe('until, the tests\' wait that fails saying what it waited for (HB-1631)', () => {
  it('answers with the first truthy value, asking at once and then again', async () => {
    let asked = 0;
    expect(await until('the third look', () => ++asked >= 3 && 'seen', { every: 1 })).toBe('seen');
    expect(asked).toBe(3);
    expect(await until('an async look', async () => 7)).toBe(7);
  });

  it('throws at its limit, naming what it waited for', async () => {
    let asked = 0;
    await expect(until('the kitchen agent to stop', () => { asked++; return false; }, { ms: 30, every: 5 }))
      .rejects.toThrow('gave up after 30 ms waiting for the kitchen agent to stop');
    expect(asked).toBeGreaterThan(1);
  });

  it('waits on the real clock while a test fakes timers', async () => {
    vi.useFakeTimers();
    try {
      let flag = false;
      // A real timer the faked clock does not move: until must see it on its own.
      const real = (await vi.importActual<typeof import('node:timers')>('node:timers')).setTimeout;
      real(() => { flag = true; }, 20);
      expect(await until('the real timer to fire', () => flag, { ms: 5_000 })).toBe(true);
      await expect(until('nothing', () => false, { ms: 20 })).rejects.toThrow('waiting for nothing');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('groupExited, the end of a process group as the tests wait for it (HB-2020)', () => {
  /**
   * Its own HOME and a PATH of the tools it runs alone (scriptEnv). Each process's life is the
   * test's to end: by its pid, a barrier it waits on, or the exit Node reaps.
   */
  const sandbox = (tools: string[]) => {
    const root = mkdtempSync(join(tmpdir(), 'hb-group-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const cleanup: string[] = [];
    onTestFinished(() => { for (const d of cleanup) rmSync(d, { recursive: true, force: true }); });
    const bin = fixtureBin(root, cleanup);
    for (const tool of tools) symlinkSync(systemTool(tool), join(bin, tool));
    return { root, env: scriptEnv(root, bin) };
  };
  /** The pid a fixture wrote in `file`, once it has. */
  const pidIn = (file: string) => until(`the pid in ${file}`, () => (existsSync(file) && Number(readFileSync(file, 'utf8').trim())) || 0);
  /** The state letter of process `pid` (R, S, Z…), and its name. */
  const stat = (pid: number) => { const s = readFileSync(`/proc/${pid}/stat`, 'utf8'); return { name: s.slice(s.indexOf('(') + 1, s.lastIndexOf(')')), state: s.slice(s.lastIndexOf(')') + 2, s.lastIndexOf(')') + 3) }; };

  it.skipIf(!existsSync('/proc/self/stat'))('counts a member that has exited and is not reaped yet (a zombie) as gone, and one still running as not', async () => {
    const { root, env } = sandbox(['bash', 'sh', 'setsid', 'mkfifo', 'sleep']);
    // A group of one, made by setsid, whose member exits once the test says so; its parent, in
    // the test's own group, never reaps it (bash has become `sleep` by then): a zombie, as on a
    // runner whose init reaps slowly. A signal 0 to the group still reaches it, which a wait for
    // the group's end took for something still running. The barrier: had it exited before bash
    // became sleep, bash could have reaped it, and there would be no zombie to ask about.
    const pidFile = join(root, 'member'), barrier = join(root, 'barrier');
    const parent = spawn('bash', ['-c', 'mkfifo "$2"; setsid sh -c \'read -r _ < "$1"\' _ "$2" & echo $! > "$1"; exec sleep 30', '_', pidFile, barrier], { stdio: 'ignore', env, cwd: root });
    onTestFinished(() => { parent.kill('SIGKILL'); });
    const member = await pidIn(pidFile);
    await until('bash to have become sleep', () => stat(parent.pid!).name === 'sleep');
    await writeFile(barrier, 'go\n');
    await until('the member to have exited, not reaped', () => exited(member));
    expect(stat(member).state).toBe('Z');
    expect(() => process.kill(-member, 0)).not.toThrow();
    // Asked again while in doubt (a process on the machine gone mid-look): "not yet" is its answer then.
    await until('the group of one zombie to read as gone', () => groupExited(member));
    // A group with a member still running is not gone; once that one has ended, it is.
    const running = spawn('sleep', ['30'], { detached: true, stdio: 'ignore', env, cwd: root });
    const ended = new Promise((r) => running.once('exit', r));
    onTestFinished(() => { running.kill('SIGKILL'); });
    expect(groupExited(running.pid!)).toBe(false);
    running.kill('SIGKILL');
    await ended;
    await until('the group to read as gone once its member has ended', () => groupExited(running.pid!));
  });

  it.skipIf(!existsSync('/proc/self/stat'))('a group whose leader has exited and whose child still runs is not gone, nor one a signal is refused for (EPERM)', async () => {
    const { root, env } = sandbox(['bash', 'sleep']);
    // The leader starts a child in its group and exits; Node reaps the leader. The child runs
    // until the test ends it. Asked by the leader's pid alone (exited), the group read as gone.
    const childFile = join(root, 'child');
    const leader = spawn('bash', ['-c', 'sleep 30 & echo $! > "$1"', '_', childFile], { detached: true, stdio: 'ignore', env, cwd: root });
    const leaderGone = new Promise((r) => leader.once('exit', r));
    const child = await pidIn(childFile);
    onTestFinished(() => { try { process.kill(child, 'SIGKILL'); } catch { /* ended */ } });
    await leaderGone;
    await until('the leader to be gone', () => exited(leader.pid!));
    expect(stat(child).state).not.toBe('Z');
    expect(groupExited(leader.pid!)).toBe(false);
    // A signal to the group refused (a process of another user's in it): no proof it is empty.
    const kill = process.kill.bind(process);
    const refused = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (pid < 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      return kill(pid, signal);
    });
    try { expect(groupExited(leader.pid!)).toBe(false); } finally { refused.mockRestore(); }
    // The child ended, by its pid: the group is gone.
    process.kill(child, 'SIGKILL');
    await until('the group to be gone once its child has ended', () => groupExited(leader.pid!));
  });
});
