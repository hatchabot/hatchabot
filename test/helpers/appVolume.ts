import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecResult } from '../../src/providers/provider.js';
import { ScriptAgent } from './scriptAgent.js';

const APPS = '/home/node/.openclaw/apps';
interface Job { id: string; name: string; enabled: boolean; every?: string }

/**
 * Agents whose volumes are folders of the test's (added to `made`, which it
 * removes). An App's steps really run there: the agent's apps folder rewritten
 * to it, a bare PATH, a temp HOME. Its scheduled tasks are in a file on it, as
 * they are in an agent, so a copy of the volume holds both.
 */
export function appVolumeAgent(made: string[]) {
  const volumes = new Map<string, string>();
  const volume = (ref: string) => {
    let v = volumes.get(ref);
    if (!v) { v = mkdtempSync(join(tmpdir(), 'hb-agentvol-')); made.push(v); mkdirSync(join(v, 'apps')); volumes.set(ref, v); }
    return v;
  };
  const inside = (ref: string, script: string, input?: Buffer): ExecResult => {
    const s = script.split(APPS).join(join(volume(ref), 'apps'));
    if (s.includes('/home/node')) throw new Error(`a step reaches outside the fake volume: ${s}`);
    const r = spawnSync('sh', ['-c', s], { input, cwd: volume(ref), env: { PATH: '/usr/bin:/bin', HOME: volume(ref), LC_ALL: 'C' } });
    return { code: r.status ?? 1, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
  };
  const jobs = (ref: string): Job[] => { const f = join(volume(ref), 'jobs.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : []; };
  let next = 1;
  return new (class extends ScriptAgent {
    override async exec(ref: string, argv: string[], opts?: { timeoutMs?: number }): Promise<ExecResult> {
      if (argv[0] !== 'cron') return super.exec(ref, argv, opts);
      const ok = (o: unknown = {}) => ({ code: 0, stdout: JSON.stringify(o), stderr: '' });
      const keep = (now: Job[]) => { writeFileSync(join(volume(ref), 'jobs.json'), JSON.stringify(now)); return ok(); };
      const [, verb, id] = argv, all = jobs(ref), value = (key: string) => (argv.includes(key) ? argv[argv.indexOf(key) + 1] : undefined);
      if (verb === 'list') return ok({ jobs: all.filter((j) => argv.includes('--all') || j.enabled) });
      if (verb === 'add') { const job = { id: `j${next++}`, name: value('--name')!, enabled: !argv.includes('--disabled'), every: value('--every') }; keep([...all, job]); return ok({ id: job.id }); }
      if (verb === 'rm') return keep(all.filter((j) => j.id !== id));
      if (verb === 'enable' || verb === 'disable') return keep(all.map((j) => (j.id === id ? { ...j, enabled: verb === 'enable' } : j)));
      return super.exec(ref, argv, opts);
    }
    override async writeToVolume(ref: string, argv: string[], input: Buffer) { return argv.join(' ').includes(APPS) ? inside(ref, argv[2]!, input) : super.writeToVolume(ref, argv, input); }
    override async exportState(ref: string): Promise<Buffer> { return execFileSync('tar', ['-czf', '-', '-C', volume(ref), '.'], { maxBuffer: 64 * 1024 * 1024 }); }
    override async importState(ref: string, data: Buffer): Promise<void> {
      await super.importState(ref, data);
      for (const f of readdirSync(volume(ref))) rmSync(join(volume(ref), f), { recursive: true, force: true });
      execFileSync('tar', ['-xzf', '-', '-C', volume(ref)], { input: data });
    }
    /** The agent's apps folder. */
    apps(ref: string) { return join(volume(ref), 'apps'); }
    /** demoapp's settings, or null with none. */
    config(ref: string) { const f = join(volume(ref), 'apps/demoapp/data/config.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null; }
    /** What really runs of demoapp: the release `current` points at (null with none), and its scheduled tasks. */
    live(ref: string) {
      let current: string | null = null;
      try { current = readlinkSync(join(volume(ref), 'apps/demoapp/current')); } catch { /* not installed */ }
      return { current, tasks: jobs(ref).filter((j) => j.name.startsWith('demoapp-') && j.enabled).map((j) => `${j.name} every ${j.every}`) };
    }
  })((script, _opts, ref) => (script.includes(APPS) ? inside(ref, script) : undefined));
}
