import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doctorReport, type DoctorFacts } from '../src/doctor.js';
import { reconcileAgents } from '../src/orchestrator/lifecycle/reconcile.js';
import { fixtureBin, fixtureToolPath, scriptEnv, shellWord } from './helpers/scriptEnv.js';
import { makeWorld, seedRunningAgent, as, type World } from './support/world.js';

// HB-2128: with little disk left, `hatchabot doctor` and the playbook said to
// run `docker system prune`. It removes every stopped container, and that is
// what an agent that is stopped or asleep is: each went FAILED, "The agent
// runtime is missing", and a message no longer woke a sleeping one.

const lowDisk = (diskFreeGb: number): DoctorFacts => ({
  nodeVersion: 'v22.22.2', dockerCli: true, dockerDaemon: { ok: true, arch: 'arm64', version: '29.0' },
  runtimeImage: { openclawVersion: '2026.9.8', sizeGb: 1.97 },
  envFile: { present: true, secretKey: true, password: true, authMode: 'accounts', publicUrl: 'https://box.tail.ts.net' },
  db: { path: '/x/hatchabot.sqlite', present: true, sizeMb: 10 },
  service: { manager: 'systemd', active: true, enabled: true },
  controlPlane: { url: 'http://localhost:8080', ok: true, version: '2.211.1' },
  diskFreeGb, backups: { dir: '/b', lastSet: '2026-12-27', ageDays: 0 },
  tailscale: { installed: true, up: true, dns: 'box.tail.ts.net' }, containers: { running: 1, total: 3 },
});

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/**
 * The person's docker, for the prune commands, as Docker documents them:
 * `system prune` and `container prune` remove every stopped container,
 * `image prune` and `builder prune` none. A folder of files is the containers.
 */
function personsDocker(w: World) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-prune-')); dirs.push(dir);
  const bin = fixtureBin(dir, dirs);
  const containers = join(dir, 'containers'); mkdirSync(containers);
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
case "$1 $2" in
  "system prune"|"container prune") for f in ${shellWord(containers)}/*; do [ "$(cat "$f")" = stopped ] && rm -f "$f"; done ;;
esac
exit 0
`, { mode: 0o755 });
  const env = scriptEnv(dir, fixtureToolPath(bin, ['cat', 'rm']));
  const names = new Map([...w.provider.runtimes].map(([ref, rt]) => [encodeURIComponent(ref), rt]));
  for (const [name, rt] of names) writeFileSync(join(containers, name), rt.phase);
  return (command: string) => {
    execFileSync('/bin/sh', ['-c', command], { env });
    const left = new Set(readdirSync(containers));
    // Docker's containers and the app's view of them are the same ones; volumes stay.
    for (const [name, rt] of names) if (!left.has(name)) rt.phase = 'absent';
  };
}

/** The docker commands in a line of advice, as a person would copy them out of it. */
const commandsIn = (advice: string): string[] => advice.match(/docker [a-z]+ [a-z]+(?: -[a-z]+)*/g) ?? [];

describe('what we say to run when the disk is filling up', () => {
  it.each([8, 2])('leaves the agents that are stopped or asleep as they were (%s GB free)', async (gb) => {
    const w = await makeWorld();
    try {
      const up = await seedRunningAgent(w, { id: 'up', slug: 'recipes', name: 'Recipes', accountId: 'recipesbot' });
      const asleep = await seedRunningAgent(w, { id: 'asleep', slug: 'garden', name: 'Garden', accountId: 'gardenbot' });
      const stopped = await seedRunningAgent(w, { id: 'stopped', slug: 'taxes', name: 'Taxes', accountId: 'taxesbot' });
      const post = (id: string, what: string) => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/${what}`, headers: as(), payload: {} });
      expect((await post(asleep, 'hibernate')).statusCode).toBe(200);
      expect((await post(stopped, 'stop')).statusCode).toBe(200);

      const commands = commandsIn(doctorReport(lowDisk(gb)).find((l) => /GB free/.test(l.text))!.fix!);
      expect(commands.length).toBeGreaterThan(0);
      const run = personsDocker(w);
      for (const c of commands) run(c);

      // The app's look at its containers, every two minutes.
      await reconcileAgents(w.store, w.providers, () => {}, { markedRunning: () => {} });
      const seen = [up, asleep, stopped].map((id) => { const a = w.store.getAgent(id)!; return `${a.name}: ${a.state}${a.hibernatedAt ? ' (asleep)' : ''}${a.stateReason ? ` - ${a.stateReason}` : ''}`; });
      expect(seen, `after "${commands.join('; ')}"`).toEqual(['Recipes: RUNNING', 'Garden: STOPPED (asleep)', 'Taxes: STOPPED']);
      expect((await post(asleep, 'wake')).statusCode).toBe(200);
    } finally { await w.f.close(); }
  });

  /** Commands that remove every stopped container, an agent's among them. */
  const TAKES_STOPPED = /\bdocker (?:-\S+ \S+ )*(?:system|container) prune\b|\bdocker (?:-\S+ \S+ )*(?:container )?rm (?:-\S+ )*["']?\$\(\s*docker (?:-\S+ \S+ )*(?:container )?(?:ps|ls)\b/;
  /** Said as what not to run ("never `docker system prune` or …"). */
  const WARNED = /\b[Nn]ever `docker (?:system|container) prune`(?: or `docker (?:system|container) prune`)?/g;

  it('no other advice or command of ours takes them either: only as what never to run, or as what did it', () => {
    const files = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [])
      .flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.(?:ts|js|mjs|cjs|html|sh|md)$/.test(e.name) ? [join(dir, e.name)] : []));
    const found: string[] = [];
    let read = 0;
    for (const f of ['README.md', 'install.sh', ...files('src'), ...files('web'), ...files('scripts'), ...files('docs')]) {
      // What changed, and the audits, tell of the past.
      if (/^docs\/(?:changelog\/|audit-)/.test(f)) continue;
      read++;
      readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        if (!TAKES_STOPPED.test(line.replace(WARNED, ''))) return;
        // A playbook entry may name it as a symptom, a check or a cause; its Fix is the advice.
        if (f.startsWith('docs/troubleshooting/') && !/^- \*\*Fix:\*\*/.test(line)) return;
        // …but for a Fix that names it as what had happened.
        if (/\bas `docker system prune -a` does\b/.test(line)) return;
        found.push(`${f}:${i + 1}: ${line.trim().slice(0, 160)}`);
      });
    }
    expect(read).toBeGreaterThan(400);
    expect(found).toEqual([]);
  });
});
