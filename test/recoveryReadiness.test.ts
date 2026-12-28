/**
 * Recovery readiness (docs/recovery-readiness-design.md): per agent, the
 * newest backup a restore could use, the sets that left it out and why, the
 * last drill that checked it, one status — read from sandboxed backup sets
 * on disk (their backup-status.json records and drill records), and the
 * route's scoping, the drill route, its schedule and its operation.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listBackups, type BackupSet } from '../src/orchestrator/backups/backupFiles.js';
import { drillDue, drillEvery, drillRunState, listDrills, resetDrillStateForTests, startDrill, type DrillRunState } from '../src/orchestrator/backups/drills.js';
import { computeReadiness, usableFor, type ReadinessAgentIn } from '../src/orchestrator/backups/recoveryReadiness.js';
import { newBootForTests, beginOperation } from '../src/orchestrator/coordination/operations.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';
import { heldStep, loopTurns } from './helpers/heldStep.js';
import { readerHome, shellWord } from './helpers/scriptEnv.js';
import { until } from './helpers/until.js';
import { quietOperations } from './helpers/quietOperations.js';

const dirs: string[] = [];
const tmp = (p: string) => { const d = readerHome(p); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Local midnight `days` ago as a set date. */
const day = (days: number, now = Date.now()) => {
  // By the calendar: on the day the clocks go back, 24 hours ago can still be today.
  const d = new Date(now);
  d.setDate(d.getDate() - days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** A backup base with dated sets: each its archives and its record, as backup-volumes.sh writes them. */
function base() {
  const b = tmp('hb-ready-');
  const set = (date: string, vols: string[], record?: Record<string, unknown>) => {
    mkdirSync(join(b, date), { recursive: true });
    writeFileSync(join(b, date, 'hatchabot.sqlite'), 'db');
    for (const v of vols) writeFileSync(join(b, date, `${v}.tgz`), 'archive');
    if (record) writeFileSync(join(b, date, 'backup-status.json'), JSON.stringify({ startedAt: `${date}T03:30:00`, finishedAt: `${date}T03:40:00`, failedVolumes: [], missing: [], orphans: [], skipped: [], ...record }));
  };
  const drill = (stamp: string, set: string, volumes: Array<Record<string, unknown>>, result = 'passed') => {
    mkdirSync(join(b, 'drills'), { recursive: true });
    writeFileSync(join(b, 'drills', `${stamp}.json`), JSON.stringify({
      version: 1, set, setState: 'complete', startedAt: new Date(`${set}T05:10:00`).toISOString(), finishedAt: new Date(`${set}T05:20:00`).toISOString(), durationSec: 600,
      trigger: 'scheduled', result, reason: '', database: 'ok', key: 'ok', volumes,
    }));
  };
  return { b, set, drill };
}

const agent = (id: string, over: Partial<ReadinessAgentIn> = {}): ReadinessAgentIn => ({
  id, name: `Test Agent ${id}`, runtimeRef: `docker://hatchabot-${id}`, createdAt: '2026-01-01T00:00:00Z', hostId: 'local', state: 'RUNNING', ...over,
});
const hosts = (id: string) => (id === 'runner' ? { name: 'Laptop runner', local: false, reachable: false } : { name: 'This machine', local: true });

describe('readiness from the sets on disk', () => {
  it('a volume left out while its files were being replaced is said so, not "its archive failed", and counted apart; a record from before the list reads as before (HB-1205)', () => {
    const w = base();
    w.set(day(3), ['hatchabot-a1-vol', 'hatchabot-a2-vol'], { state: 'complete', captured: ['hatchabot-a1-vol', 'hatchabot-a2-vol'] });
    // Last night a1 was being restored, and a2's archive failed: both in failedVolumes, as older readers read them; a1 in replacing too.
    w.set(day(1), [], { state: 'incomplete', failedVolumes: ['hatchabot-a1-vol', 'hatchabot-a2-vol'], replacing: ['hatchabot-a1-vol'], captured: [] });
    const sets = listBackups(w.b);
    expect(sets.find((s) => s.date === day(1))).toMatchObject({ failedVolumes: ['hatchabot-a1-vol', 'hatchabot-a2-vol'], replacing: ['hatchabot-a1-vol'] });
    const r = computeReadiness({ sets, drills: [], agents: [agent('a1'), agent('a2')], host: hosts, now: Date.now() });
    const by = Object.fromEntries(r.agents.map((a) => [a.agentId, a]));
    expect(by.a1!.leftOut).toEqual({ count: 1, of: 2, asleep: 0, replacing: 1, failed: 0, missing: 0, other: 0 });
    expect(by.a1!.line).toBe(`Its newest backup is from ${day(3)} (3 days ago) — left out of 1 of the last 2 backups: its files were being replaced (a restore, an import or a move): the next backup takes it.`);
    expect(by.a2!.leftOut).toMatchObject({ count: 1, replacing: 0, failed: 1 });
    expect(by.a2!.line).toContain('left out of 1 of the last 2 backups: its archive failed.');
    // Two nights, one of each: both said, each with its count.
    w.set(day(2), [], { state: 'incomplete', failedVolumes: ['hatchabot-a1-vol'], captured: [] });
    const two = computeReadiness({ sets: listBackups(w.b), drills: [], agents: [agent('a1')], host: hosts, now: Date.now() }).agents[0]!;
    expect(two.leftOut).toMatchObject({ count: 2, of: 3, replacing: 1, failed: 1 });
    expect(two.line).toContain('left out of 2 of the last 3 backups: its files were being replaced (a restore, an import or a move): the next backup takes it (1); its archive failed (1).');
    // A record from before the list: no replacing, so read as before.
    expect(listBackups(w.b).find((s) => s.date === day(2))!.replacing).toBeUndefined();
  });

  it.each(['Australia/Sydney', 'America/Los_Angeles', 'UTC'])('in %s a drill is dated by the day there, as the backup it checked is (HB-2196)', (zone) => {
    vi.stubEnv('TZ', zone);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const w = base();
    w.set(day(0), ['hatchabot-a1-vol'], { state: 'complete', captured: ['hatchabot-a1-vol'] });
    const line = (result: 'passed' | 'failed') => {
      w.drill('2026-01-05T05-10-00Z', day(0), [{ volume: 'hatchabot-a1-vol', readable: true, layout: true, restored: result === 'passed', note: '', result }], result);
      const a = computeReadiness({ sets: listBackups(w.b), drills: listDrills(w.b), agents: [agent('a1')], host: hosts, now: Date.now() }).agents[0]!;
      expect(a.drill!.day).toBe(day(0)); // what the page shows, wherever it is open
      return a.line;
    };
    expect(line('passed')).toBe(`Recoverable from ${day(0)} · last drill ${day(0)} passed`);
    expect(line('failed')).toContain(`the last drill (${day(0)}) failed`);
  });

  it('a copy with a damaged database in it is said to be that, and an older whole one is what a restore picks (HB-2134)', () => {
    const w = base();
    w.set(day(1), ['hatchabot-a1-vol'], { state: 'complete', captured: ['hatchabot-a1-vol'] });
    w.set(day(0), ['hatchabot-a1-vol'], { state: 'incomplete', failedVolumes: ['hatchabot-a1-vol'], damaged: ['hatchabot-a1-vol'], captured: [] });
    const [a1] = computeReadiness({ sets: listBackups(w.b), drills: [], agents: [agent('a1')], host: hosts, now: Date.now() }).agents;
    expect(a1).toMatchObject({ latestUsable: { date: day(1) }, leftOut: { count: 1, damaged: 1, failed: 0 } });
    expect(a1!.restorable.map((s) => s.date)).toEqual([day(1)]);
    w.set(day(1), [], { state: 'incomplete', failedVolumes: ['hatchabot-a1-vol'], captured: [] });
    rmSync(join(w.b, day(1), 'hatchabot-a1-vol.tgz'), { force: true });
    expect(computeReadiness({ sets: listBackups(w.b), drills: [], agents: [agent('a1')], host: hosts, now: Date.now() }).agents[0]!.line)
      .toBe('No backup holds it — left out of the last 2 backups: a database in its copy was damaged (1); its archive failed (1).');
    // The drill says it of a set from before this was looked at.
    w.set(day(1), ['hatchabot-a1-vol'], { state: 'complete', captured: ['hatchabot-a1-vol'] });
    w.drill('2026-01-05T05-10-00Z', day(1), [{ volume: 'hatchabot-a1-vol', readable: true, layout: true, restored: false, note: 'database', result: 'failed' }], 'failed');
    expect(computeReadiness({ sets: listBackups(w.b), drills: listDrills(w.b), agents: [agent('a1')], host: hosts, now: Date.now() }).agents[0]!.line).toContain('failed: a database in it is damaged');
  });

  it('a drill record with no time in it is told without a day (HB-2196)', () => {
    const w = base();
    w.set(day(0), ['hatchabot-a1-vol'], { state: 'complete', captured: ['hatchabot-a1-vol'] });
    w.drill('2026-01-05T05-10-00Z', day(0), [{ volume: 'hatchabot-a1-vol', readable: true, layout: true, restored: true, note: '', result: 'passed' }]);
    const told = (passed: boolean, at: string) => {
      const drills = listDrills(w.b).map((d) => ({ ...d, startedAt: at, finishedAt: at, volumes: d.volumes.map((v) => ({ ...v, passed })) }));
      return computeReadiness({ sets: listBackups(w.b), drills, agents: [agent('a1')], host: hosts, now: Date.now() }).agents[0]!;
    };
    for (const at of ['', 'soon']) {
      expect(told(true, at)).toMatchObject({ line: `Recoverable from ${day(0)} · last drill passed`, drill: { day: '' } });
      expect(told(false, at).line).toMatch(/ · the last drill failed: /);
    }
  });

  it('ready, never drilled, drill failed; an incomplete set counts only for an agent captured whole', () => {
    const w = base();
    w.set(day(3), ['hatchabot-a1-vol', 'hatchabot-a2-vol', 'hatchabot-a3-vol'], { state: 'complete', captured: ['hatchabot-a1-vol', 'hatchabot-a2-vol', 'hatchabot-a3-vol'] });
    // Last night: a3 failed, so the set is incomplete — a1 is in it whole, a2's
    // archive is on disk but the record does not say it was captured.
    w.set(day(1), ['hatchabot-a1-vol', 'hatchabot-a2-vol'], { state: 'incomplete', failedVolumes: ['hatchabot-a3-vol'], captured: ['hatchabot-a1-vol'] });
    w.drill('2026-01-05T05-10-00Z', day(3), [
      { volume: 'hatchabot-a1-vol', readable: true, layout: true, restored: true, note: '', result: 'passed' },
      { volume: 'hatchabot-a3-vol', readable: true, layout: true, restored: false, note: 'extract', result: 'failed' },
    ], 'failed');
    const r = computeReadiness({ sets: listBackups(w.b), drills: listDrills(w.b), agents: [agent('a1'), agent('a2'), agent('a3')], host: hosts, now: Date.now() });
    const by = Object.fromEntries(r.agents.map((a) => [a.agentId, a]));
    expect(by.a1).toMatchObject({ status: 'ready', latestUsable: { date: day(1), complete: false } });
    expect(by.a1!.line).toBe(`Recoverable from ${day(1)} · last drill ${day(3)} passed`);
    expect(by.a1!.drill).toMatchObject({ passed: true, restored: true, checks: ['archive read whole', 'OpenClaw files found', 'restored into a throwaway volume with no network'] });
    // a2: last night's archive is not usable (not captured), so its newest is 3 days old.
    expect(by.a2).toMatchObject({ status: 'stale', latestUsable: { date: day(3), ageDays: 3 }, leftOut: { count: 1, of: 2, failed: 1 } });
    expect(by.a2!.line).toMatch(new RegExp(`Its newest backup is from ${day(3)} \\(3 days ago\\) — left out of 1 of the last 2 backups: its archive failed`));
    // a3 failed last night, and its drill failed: stale wins (older than 2 days).
    expect(by.a3).toMatchObject({ status: 'stale', drill: { passed: false, checks: expect.arrayContaining(['it did not restore into a fresh volume']) } });
    expect(by.a3!.restorable.map((s) => s.date)).toEqual([day(3)]);
    expect(by.a3!.restorable[0]).toMatchObject({ drill: 'failed' });
    expect(r).toMatchObject({ newestSet: day(1), newestFresh: true });
  });

  it('a passed drill of a volume whose name is longer than 80 characters is its proof (HB-1101)', () => {
    // A custom prefix (HATCHABOT_PREFIX) long enough to make its volumes' names pass 80.
    const prefix = 'household-garden-shed-household-garden-shed-household-garden-shed';
    vi.stubEnv('HATCHABOT_PREFIX', prefix);
    try {
      const w = base();
      const container = `${prefix}-kitchen-helper-9221b8b8`;
      const vol = `${container}-vol`;
      expect(vol.length).toBeGreaterThan(80);
      w.set(day(0), [vol], { state: 'complete', captured: [vol] });
      w.drill('2026-01-05T05-10-00Z', day(0), [{ volume: vol, readable: true, layout: true, restored: true, note: '', result: 'passed' }]);
      expect(listDrills(w.b)[0]!.volumes[0]!.volume).toBe(vol);
      const r = computeReadiness({ sets: listBackups(w.b), drills: listDrills(w.b), agents: [agent('long', { runtimeRef: `docker://${container}` })], host: hosts, now: Date.now() });
      expect(r.agents[0]).toMatchObject({ status: 'ready', drill: { passed: true } });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a drill record of more than 500 volumes keeps every one, so the 501st has its proof (HB-1101)', () => {
    const w = base();
    const vols = Array.from({ length: 501 }, (_, i) => `hatchabot-agent-${String(i).padStart(3, '0')}-9221b8b8-vol`);
    w.set(day(0), vols, { state: 'complete', captured: vols });
    w.drill('2026-01-05T05-10-00Z', day(0), vols.map((volume) => ({ volume, readable: true, layout: true, restored: true, note: '', result: 'passed' })));
    expect(listDrills(w.b)[0]!.volumes).toHaveLength(501);
    const r = computeReadiness({ sets: listBackups(w.b), drills: listDrills(w.b), agents: [agent('last', { runtimeRef: 'docker://hatchabot-agent-500-9221b8b8' })], host: hosts, now: Date.now() });
    expect(r.agents[0]).toMatchObject({ status: 'ready', drill: { passed: true } });
  });

  it('a drill that found an archive missing from its set says so (HB-0276)', () => {
    const w = base();
    w.set(day(0), ['hatchabot-a1-vol'], { state: 'complete', captured: ['hatchabot-a1-vol', 'hatchabot-a2-vol'] });
    w.drill('2026-01-05T05-10-00Z', day(0), [
      { volume: 'hatchabot-a1-vol', readable: true, layout: true, restored: true, note: '', result: 'passed' },
      { volume: 'hatchabot-a2-vol', readable: null, layout: null, restored: null, note: 'missing', result: 'failed' },
    ], 'failed');
    const r = computeReadiness({ sets: listBackups(w.b), drills: listDrills(w.b), agents: [agent('a1'), agent('a2')], host: hosts, now: Date.now() });
    const a2 = r.agents.find((a) => a.agentId === 'a2')!;
    expect(a2.drill).toMatchObject({ passed: false, restored: null, checks: ['its archive is not in the set'] });
  });

  it('a record from before "captured": an archive there and not failed is whole', () => {
    const w = base();
    w.set(day(0), ['hatchabot-a1-vol'], { state: 'incomplete', failedVolumes: ['hatchabot-a2-vol'] });
    const [set] = listBackups(w.b);
    expect(set!.captured).toBeUndefined();
    expect(usableFor(set!, 'hatchabot-a1-vol')).toBe(true);
    expect(usableFor(set!, 'hatchabot-a2-vol')).toBe(false);
  });

  it('a volume that failed in a later run of the same day: the earlier run\'s whole archive is still offered (HB-0471)', () => {
    const w = base();
    w.set(day(2), ['hatchabot-a1-vol'], { state: 'complete', captured: ['hatchabot-a1-vol'] });
    // The morning's run took a1 whole; a noon run failed on it and left that archive as it was.
    w.set(day(0), ['hatchabot-a1-vol'], { state: 'incomplete', failedVolumes: ['hatchabot-a1-vol'], captured: ['hatchabot-a1-vol'] });
    const sets = listBackups(w.b);
    expect(usableFor(sets[0]!, 'hatchabot-a1-vol')).toBe(true);
    const r = computeReadiness({ sets, drills: [], agents: [agent('a1')], host: hosts, now: Date.now() });
    const a1 = r.agents[0]!;
    expect(a1).toMatchObject({ latestUsable: { date: day(0), complete: false }, leftOut: { count: 0 } });
    expect(a1.restorable.map((s) => s.date)).toEqual([day(0), day(2)]);
    // Failed and never captured whole that day: still not offered.
    const v = base();
    v.set(day(0), ['hatchabot-a1-vol'], { state: 'incomplete', failedVolumes: ['hatchabot-a1-vol'], captured: [] });
    expect(usableFor(listBackups(v.b)[0]!, 'hatchabot-a1-vol')).toBe(false);
  });

  it('a runner asleep night after night: stale, why, and its runner not answering; the alert while the machine is fresh', () => {
    const w = base();
    w.set(day(4), ['hatchabot-a1-vol', 'hatchabot-r1-vol'], { state: 'complete' });
    for (const d of [3, 2, 1, 0]) w.set(day(d), ['hatchabot-a1-vol'], { state: 'complete', skipped: ['hatchabot-r1-vol'] });
    const r = computeReadiness({ sets: listBackups(w.b), drills: [], agents: [agent('a1'), agent('r1', { hostId: 'runner' })], host: hosts, now: Date.now() });
    const r1 = r.agents.find((a) => a.agentId === 'r1')!;
    expect(r1).toMatchObject({ status: 'stale', runner: { name: 'Laptop runner', reachable: false }, leftOut: { count: 4, of: 5, asleep: 4 } });
    expect(r1.line).toBe(`Its newest backup is from ${day(4)} (4 days ago) — left out of 4 of the last 5 backups: its machine (Laptop runner) was asleep or offline. Laptop runner is not answering now.`);
    expect(r1.alert).toEqual({ key: `recovery:${day(4)}`, why: expect.stringMatching(/^Its newest backup is from .*\(its settings → Advanced → Recovery\)$/) });
    // a1 is fine and never drilled: no alert.
    expect(r.agents.find((a) => a.agentId === 'a1')).toMatchObject({ status: 'never drilled', line: `Recoverable from ${day(0)} · never drilled` });
    expect(r.agents.find((a) => a.agentId === 'a1')!.alert).toBeUndefined();
  });

  it('the fold: when the whole machine is late, no agent carries its own alert', () => {
    const w = base();
    w.set(day(5), ['hatchabot-a1-vol'], { state: 'complete' });
    const r = computeReadiness({ sets: listBackups(w.b), drills: [], agents: [agent('a1'), agent('a2')], host: hosts, now: Date.now() });
    expect(r.newestFresh).toBe(false);
    expect(r.agents.map((a) => [a.status, !!a.alert])).toEqual([['stale', false], ['not covered', false]]);
  });

  it.each([1, 12, 23])('missing, new, absent and archived agents at hour %s: creation follows the backup', (hour) => {
    const now = new Date(2026, 0, 10, hour).getTime();
    const w = base();
    w.set(day(1, now), ['hatchabot-a1-vol'], { state: 'incomplete', missing: ['hatchabot-a2-vol'], failedVolumes: ['hatchabot-a2-vol'], captured: ['hatchabot-a1-vol'] });
    w.set(day(0, now), ['hatchabot-a1-vol'], { startedAt: new Date(now - 3_600_000).toISOString(), finishedAt: new Date(now - 1_800_000).toISOString(), state: 'incomplete', missing: ['hatchabot-a2-vol'], failedVolumes: ['hatchabot-a2-vol'], captured: ['hatchabot-a1-vol'] });
    const r = computeReadiness({
      sets: listBackups(w.b), drills: [], host: hosts, now,
      agents: [agent('a1'), agent('a2'), agent('a3', { createdAt: new Date(now).toISOString() }), agent('a4', { runtimeRef: undefined }), agent('a5', { state: 'ARCHIVED' })],
    });
    const by = Object.fromEntries(r.agents.map((a) => [a.agentId, a]));
    expect(by.a2).toMatchObject({ status: 'not covered', leftOut: { count: 2, of: 2, missing: 2 } });
    expect(by.a2!.line).toBe('No backup holds it — left out of the last 2 backups: its volume was not there.');
    expect(by.a2!.alert).toMatchObject({ key: 'recovery:none' });
    expect(by.a3).toMatchObject({ status: 'new', line: 'Not backed up yet — it was made after the last backup.' });
    expect(by.a3!.alert).toBeUndefined();
    expect(by.a4).toBeUndefined();
    expect(by.a5).toMatchObject({ status: 'not covered' });
    expect(by.a5!.alert).toBeUndefined(); // archived: no alert
  });

  it('a set still being written never counts; drill records are read defensively', () => {
    const w = base();
    w.set(day(0), ['hatchabot-a1-vol'], { state: 'running', startedAt: new Date().toISOString() });
    mkdirSync(join(w.b, 'drills'));
    writeFileSync(join(w.b, 'drills', '2026-01-01T05-00-00Z.json'), 'not json');
    writeFileSync(join(w.b, 'drills', 'notes.txt'), 'ignored');
    expect(listDrills(w.b)).toEqual([]);
    const r = computeReadiness({ sets: listBackups(w.b), drills: [], agents: [agent('a1')], host: hosts, now: Date.now() });
    expect(r.agents[0]).toMatchObject({ status: 'not covered' });
    expect(r.newestSet).toBeUndefined();
  });

  it('another install\'s newer set with an archive of the same name: a restore choice, never what covers it (seventh review)', () => {
    const w = base();
    w.set(day(3), ['hatchabot-a1-vol', 'hatchabot-a2-vol'], { state: 'complete', captured: ['hatchabot-a1-vol', 'hatchabot-a2-vol'] });
    // Last night's own set left a1 out (its archive failed); a2 is in it.
    w.set(day(1), ['hatchabot-a2-vol'], { state: 'incomplete', failedVolumes: ['hatchabot-a1-vol'], captured: ['hatchabot-a2-vol'] });
    w.set(day(0), ['hatchabot-a1-vol'], { state: 'complete', captured: ['hatchabot-a1-vol'] });
    const now = Date.now();
    // Today's set is another install's (BackupSet.foreign): its a1 archive is not this agent's proof.
    const sets = listBackups(w.b).map((s) => (s.date === day(0, now) ? { ...s, foreign: true } : s));
    const drills = [{ id: '2026-01-05T05-10-00Z', set: day(3), finishedAt: `${day(3)}T05:20:00Z`, startedAt: `${day(3)}T05:10:00Z`, volumes: [{ volume: 'hatchabot-a1-vol', passed: true, restored: true, readable: true, layout: true, note: '' }] }];
    const r = computeReadiness({ sets, drills: drills as never, agents: [agent('a1'), agent('a2')], host: hosts, now });
    const by = Object.fromEntries(r.agents.map((a) => [a.agentId, a]));
    expect(r.newestSet).toBe(day(1, now));
    // Its own newest holding it is three days old: stale, and left out of last night's.
    expect(by.a1).toMatchObject({ status: 'stale', leftOut: { count: 1, failed: 1 } });
    expect(by.a1!.line).toMatch(new RegExp(`^Its newest backup is from ${day(3, now)} \\(3 days ago\\).* A newer copy made by another install, or under an earlier key, is from ${day(0, now)}\\.$`));
    expect(by.a1!.alert).toBeDefined();
    // Offered first, labelled, then its own.
    expect(by.a1!.restorable.map((s) => [s.date, !!s.otherKey])).toEqual([[day(0, now), true], [day(3, now), false]]);
    expect(by.a1!.latestUsable).toMatchObject({ date: day(0, now), otherKey: true });
    // Restore… picks this install's own first (eighth review).
    expect(by.a1!.ownLatest).toMatchObject({ date: day(3, now), ageDays: 3 });
    expect(by.a2).toMatchObject({ status: 'never drilled' });

    // With no own set holding it at all: not covered, though the other install's set has it.
    const only = computeReadiness({ sets: sets.filter((s) => s.date !== day(3, now)), drills: [], agents: [agent('a1')], host: hosts, now });
    expect(only.agents[0]).toMatchObject({ status: 'not covered', restorable: [expect.objectContaining({ date: day(0, now), otherKey: true })] });
    expect(only.agents[0]!.line).toMatch(new RegExp(`^None of this install's backups holds it — left out of the last backup: its archive failed\\. A copy made by another install, or under an earlier key, is from ${day(0, now)}\\.$`));
    expect(only.agents[0]!.alert).toMatchObject({ key: 'recovery:none' });
    expect(only.agents[0]!.ownLatest).toBeUndefined();
  });
  it('fifteen newer sets of another install\'s: the own older one is still among the choices, and the one picked (tenth review)', () => {
    const w = base();
    w.set(day(20), ['hatchabot-a1-vol'], { state: 'complete', captured: ['hatchabot-a1-vol'] });
    for (let d = 0; d < 15; d++) w.set(day(d), ['hatchabot-a1-vol'], { state: 'complete', captured: ['hatchabot-a1-vol'] });
    const now = Date.now();
    const sets = listBackups(w.b).map((s) => (s.date === day(20, now) ? s : { ...s, foreign: true }));
    const a1 = computeReadiness({ sets, drills: [], agents: [agent('a1')], host: hosts, now }).agents[0]!;
    expect(a1.restorable).toHaveLength(14);
    expect(a1.restorable.filter((s) => !s.otherKey).map((s) => s.date)).toEqual([day(20, now)]);
    // Newest first still: the other install's newest kept, the own one last.
    expect(a1.restorable[0]).toMatchObject({ date: day(0, now), otherKey: true });
    expect(a1.restorable.at(-1)).toMatchObject({ date: day(20, now) });
    expect(a1.ownLatest).toMatchObject({ date: day(20, now) });
    // As the page picks (web/index.html, v2RecoveryToggle): ownLatest, being among the choices.
    expect(a1.restorable.some((s) => s.date === a1.ownLatest!.date)).toBe(true);
  });
  it('every night this install kept is a choice, however many: a year and more of them; another install\'s only fill the list up to 14 (HB-2214)', () => {
    const now = Date.now();
    const night = (d: number, foreign = false): BackupSet => ({ date: day(d, now), sizeBytes: 9, hasDb: true, hasKey: false, complete: true, captured: ['hatchabot-a1-vol'],
      volumes: [{ name: 'a1-vol', file: 'hatchabot-a1-vol.tgz', sizeBytes: 7 }], ...(foreign ? { foreign: true } : {}) });
    const offered = (sets: BackupSet[]) => computeReadiness({ sets, drills: [], agents: [agent('a1')], host: hosts, now }).agents[0]!.restorable.map((s) => `${s.date}${s.otherKey ? ' other' : ''}`);
    const nights = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
    // 400 own, with another install's newer and older ones around them: the own, newest first, and no other.
    expect(offered([...nights(0, 3).map((d) => night(d, true)), ...nights(3, 403).map((d) => night(d)), ...nights(403, 410).map((d) => night(d, true))]))
      .toEqual(nights(3, 403).map((d) => day(d, now)));
    // Ten own and twenty newer of another install's: the own, and the four newest of the others.
    expect(offered([...nights(0, 20).map((d) => night(d, true)), ...nights(20, 30).map((d) => night(d))]))
      .toEqual([...nights(0, 4).map((d) => `${day(d, now)} other`), ...nights(20, 30).map((d) => day(d, now))]);
  });
});

describe('the drill schedule', () => {
  const at = (h: number) => { const d = new Date(); d.setHours(h, 15, 0, 0); return d; };
  const today = (now: Date) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  it('off by default; anything unknown is off', () => {
    expect(drillEvery({})).toBe('off');
    expect(drillEvery({ HATCHABOT_DRILL_EVERY: 'hourly' })).toBe('off');
    expect(drillEvery({ HATCHABOT_DRILL_EVERY: 'Weekly' })).toBe('weekly');
  });
  it('in the quiet hours, after today\'s backup, one at a time, once a period (a failed one again the next morning)', () => {
    const now = at(5);
    const base = { every: 'weekly' as const, now, newestSet: { date: today(now), finishedAt: now.toISOString() }, backupRunning: false, drillRunning: false };
    expect(drillDue(base)).toEqual({ due: true, why: 'due' });
    expect(drillDue({ ...base, every: 'off' }).due).toBe(false);
    expect(drillDue({ ...base, now: at(3), newestSet: { date: today(at(3)) } }).why).toBe('outside the quiet hours');
    expect(drillDue({ ...base, newestSet: { date: '2020-01-01' } }).why).toBe("today's backup has not run");
    expect(drillDue({ ...base, newestSet: { date: today(now), running: true } }).why).toBe('a backup is running');
    expect(drillDue({ ...base, backupRunning: true }).due).toBe(false);
    expect(drillDue({ ...base, drillRunning: true }).why).toBe('a drill is running');
    const twoDays = new Date(now.getTime() - 2 * 86_400_000).toISOString();
    expect(drillDue({ ...base, lastDrillAt: twoDays, lastDrillPassed: true }).why).toBe('drilled recently');
    expect(drillDue({ ...base, lastDrillAt: twoDays, lastDrillPassed: false }).due).toBe(true);
    expect(drillDue({ ...base, every: 'daily', lastDrillAt: twoDays, lastDrillPassed: true }).due).toBe(true);
    // Last week's drill started a little later in the morning: due all the same.
    const lastWeek = new Date(now.getTime() - 7 * 86_400_000 + 30 * 60_000).toISOString();
    expect(drillDue({ ...base, lastDrillAt: lastWeek, lastDrillPassed: true }).due).toBe(true);
  });
});

describe('GET /v1/backups/readiness and the drill routes', () => {
  const bdir = readerHome('hb-ready-route-');
  dirs.push(bdir);
  const saved = { dir: process.env.HATCHABOT_BACKUP_DIR, env: process.env.HATCHABOT_ENV_FILE, every: process.env.HATCHABOT_DRILL_EVERY, script: process.env.HATCHABOT_DRILL_SCRIPT };
  beforeAll(() => { process.env.HATCHABOT_BACKUP_DIR = bdir; });
  afterAll(() => {
    for (const [k, v] of [['HATCHABOT_BACKUP_DIR', saved.dir], ['HATCHABOT_ENV_FILE', saved.env], ['HATCHABOT_DRILL_EVERY', saved.every], ['HATCHABOT_DRILL_SCRIPT', saved.script]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  afterEach(() => { resetDrillStateForTests(); vi.restoreAllMocks(); });

  async function world() {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1', name: 'Test Agent', slug: 'test-agent' });
    await seedRunningAgent(w, { id: 'a2', name: 'Other Agent', slug: 'other-agent', owner: 'someone-else', accountId: 'otherbot' });
    mkdirSync(join(bdir, day(0)), { recursive: true });
    writeFileSync(join(bdir, day(0), 'hatchabot.sqlite'), 'db');
    writeFileSync(join(bdir, day(0), 'a1-vol.tgz'), 'archive');
    writeFileSync(join(bdir, day(0), 'a2-vol.tgz'), 'archive');
    writeFileSync(join(bdir, day(0), 'backup-status.json'), JSON.stringify({ state: 'complete', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), captured: ['a1-vol', 'a2-vol'] }));
    return w;
  }

  it('the machine owner sees every agent and the last drill; another owner only their own, and cannot restore', async () => {
    const w = await world();
    const mine = (await w.f.inject({ method: 'GET', url: '/v1/backups/readiness', headers: as() })).json();
    expect(mine.agents.map((a: { agentId: string }) => a.agentId).sort()).toEqual(['a1', 'a2']);
    expect(mine).toMatchObject({ canRestore: true, drill: { every: 'off', run: { status: 'idle' } } });
    expect(mine.agents[0].restorable).toBeUndefined(); // the list leaves the choices out
    const theirs = (await w.f.inject({ method: 'GET', url: '/v1/backups/readiness', headers: as('someone-else') })).json();
    expect(theirs.agents.map((a: { agentId: string }) => a.agentId)).toEqual(['a2']);
    expect(theirs.canRestore).toBe(false);
    expect(theirs.drill.run).toBeUndefined();
    expect(theirs.drill.last).toBeUndefined();
    // One agent, with the sets a restore can use: only one the caller may see.
    const one = (await w.f.inject({ method: 'GET', url: '/v1/backups/readiness?agentId=a1', headers: as() })).json();
    expect(one.agents).toHaveLength(1);
    expect(one.agents[0].restorable).toEqual([{ date: day(0), sizeBytes: 7, complete: true, hasDb: true }]);
    const notTheirs = (await w.f.inject({ method: 'GET', url: '/v1/backups/readiness?agentId=a1', headers: as('someone-else') })).json();
    expect(notTheirs.agents).toEqual([]);
  });

  it('an agent\'s Restore… offers the nights Settings → Backups lists for it: forty, with 90 days kept (HB-2214)', async () => {
    const w = await world();
    const kept = tmp('hb-ready-nights-');
    vi.stubEnv('HATCHABOT_BACKUP_DIR', kept);
    vi.stubEnv('HATCHABOT_BACKUP_KEEP_DAYS', '90');
    try {
      for (let n = 0; n < 40; n++) {
        mkdirSync(join(kept, day(n)));
        writeFileSync(join(kept, day(n), 'hatchabot.sqlite'), 'db');
        writeFileSync(join(kept, day(n), 'a1-vol.tgz'), 'archive');
        writeFileSync(join(kept, day(n), 'backup-status.json'), JSON.stringify({ state: 'complete', startedAt: `${day(n)}T03:30:00`, finishedAt: `${day(n)}T03:40:00`, captured: ['a1-vol'] }));
      }
      const listed = (await w.f.inject({ method: 'GET', url: '/v1/backups', headers: as() })).json();
      expect([listed.keepDays, listed.backups.length]).toEqual([90, 40]);
      const one = (await w.f.inject({ method: 'GET', url: '/v1/backups/readiness?agentId=a1', headers: as() })).json();
      expect(one.agents[0].restorable.map((s: { date: string }) => s.date)).toEqual(listed.backups.map((s: { date: string }) => s.date));
    } finally { vi.unstubAllEnvs(); }
  });

  it('Run a drill now: machine owner only; recorded as an operation of this machine, with the record\'s verdict', async () => {
    const w = await world();
    expect((await w.f.inject({ method: 'POST', url: '/v1/backups/drill', headers: as('someone-else') })).statusCode).toBe(403);
    const scripts = tmp('hb-drill-script-');
    const script = join(scripts, 'drill.sh');
    // A stand-in for the drill: writes the record the real one would (no docker anywhere).
    writeFileSync(script, `#!/bin/sh
mkdir -p "$HATCHABOT_BACKUP_DIR/drills"
printf '{"version":1,"set":"${day(0)}","setState":"complete","startedAt":"%s","finishedAt":"%s","durationSec":3,"trigger":"%s","result":"passed","reason":"","database":"ok","key":"ok","volumes":[{"volume":"a1-vol","readable":true,"layout":true,"restored":true,"note":"","result":"passed"}]}' "$(date -u +%FT%TZ)" "$(date -u +%FT%TZ)" "$HATCHABOT_DRILL_TRIGGER" > "$HATCHABOT_BACKUP_DIR/drills/$(date -u +%Y-%m-%dT%H-%M-%SZ).json"
echo "made-up drill passed"
`);
    chmodSync(script, 0o700);
    process.env.HATCHABOT_DRILL_SCRIPT = script;
    const res = await w.f.inject({ method: 'POST', url: '/v1/backups/drill', headers: as() });
    expect(res.statusCode).toBe(200);
    expect(res.json().run.status).toBe('running');
    const op = w.store.listMachineOperations(['h1']).find((o) => o.kind === 'restore-drill')!;
    expect(op).toBeTruthy();
    await vi.waitFor(() => expect(w.store.getOperation(op.id)!.status).toBe('succeeded'));
    expect(w.store.getOperation(op.id)!.outcome).toBe(`Passed: 1 agent checked from the ${day(0)} backup, 1 restored into a throwaway volume.`);
    expect(listDrills(bdir)[0]).toMatchObject({ trigger: 'app', passed: true });
    const after = (await w.f.inject({ method: 'GET', url: '/v1/backups/readiness', headers: as() })).json();
    expect(after.drill.last).toMatchObject({ passed: true, checked: 1, restored: 1, set: day(0), day: day(0, Date.parse(after.drill.last.at)) });
    expect(JSON.stringify(after.drill.last)).not.toContain('a1-vol'); // counts, not volume names
    expect(after.agents.find((a: { agentId: string }) => a.agentId === 'a1')).toMatchObject({ status: 'ready', drill: { passed: true } });
    expect(after.agents.find((a: { agentId: string }) => a.agentId === 'a2')).toMatchObject({ status: 'never drilled' });
    rmSync(join(bdir, 'drills'), { recursive: true, force: true });
  });

  it('the schedule: off by default, set from the page into .env, and the sweep starts one when due', async () => {
    const w = await world();
    const envDir = tmp('hb-drill-env-');
    process.env.HATCHABOT_ENV_FILE = join(envDir, '.env');
    writeFileSync(process.env.HATCHABOT_ENV_FILE, 'PORT=8080\n');
    delete process.env.HATCHABOT_DRILL_EVERY;
    expect((await w.f.inject({ method: 'PUT', url: '/v1/backups/drill-schedule', headers: as('someone-else'), payload: { every: 'weekly' } })).statusCode).toBe(403);
    expect((await w.f.inject({ method: 'PUT', url: '/v1/backups/drill-schedule', headers: as(), payload: { every: 'hourly' } })).statusCode).toBe(400);
    const sweep = w.routes!.services.backups.drills.drillSweep;
    const five = new Date(); five.setHours(5, 30, 0, 0);
    expect(await sweep(five)).toBe(false); // off
    const res = await w.f.inject({ method: 'PUT', url: '/v1/backups/drill-schedule', headers: as(), payload: { every: 'weekly' } });
    expect(res.json()).toEqual({ every: 'weekly' });
    expect(readFileSync(process.env.HATCHABOT_ENV_FILE, 'utf8')).toMatch(/^HATCHABOT_DRILL_EVERY=weekly$/m);
    const scripts = tmp('hb-drill-script-');
    writeFileSync(join(scripts, 'drill.sh'), '#!/bin/sh\necho "made-up drill"\n', { mode: 0o700 });
    process.env.HATCHABOT_DRILL_SCRIPT = join(scripts, 'drill.sh');
    const noon = new Date(five); noon.setHours(12);
    expect(await sweep(noon)).toBe(false); // not in the quiet hours
    if (day(0) === `${five.getFullYear()}-${String(five.getMonth() + 1).padStart(2, '0')}-${String(five.getDate()).padStart(2, '0')}`) {
      expect(await sweep(five)).toBe(true);
      const op = w.store.listMachineOperations(['h1']).find((o) => o.kind === 'restore-drill')!;
      expect(op.params).toMatchObject({ trigger: 'scheduled' });
      await vi.waitFor(() => expect(w.store.getOperation(op.id)!.status).not.toBe('running'));
    }
    delete process.env.HATCHABOT_DRILL_EVERY;
  });

  it('the time limit stops the step the drill is in, not only the script (HB-0368 review)', async () => {
    // Like the real script: a TERM trap, and a long step it waits for. bash runs
    // the trap only when that step ends, so the signal must reach the step too.
    // The step is 60 s, past the test's own 40. The time limit's timers are
    // faked: its TERM is sent once the drill is in the step, and its KILL (the
    // default three minutes on) never comes, so a drill that ends at all had
    // its TERM reach the step, however slow the machine (HB-1631).
    const dir = tmp('hb-drill-slow-'), script = join(dir, 'drill.sh'), began = join(dir, 'began');
    writeFileSync(script, `#!/bin/bash\ntrap 'exit 143' TERM\nx=$(: > ${shellWord(began)}; sleep 60; echo done)\necho "$x"\n`);
    chmodSync(script, 0o700);
    process.env.HATCHABOT_DRILL_SCRIPT = script;
    let done: DrillRunState | undefined;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(startDrill(Date.now(), 'app', (s) => { done = s; }, 300).status).toBe('running');
      await until('the drill to reach its long step', () => existsSync(began));
      await vi.advanceTimersByTimeAsync(300); // the time limit: the TERM
      await until('the drill to end', () => done, { ms: 30_000 });
    } finally { vi.useRealTimers(); }
    expect(done).toMatchObject({ status: 'error' });
    expect(done!.summary).toContain('was stopped');
  }, 40_000);
  it('a clean-up the drill\'s trap begins after the time limit, stuck on Docker, is killed and the drill settled (HB-0924)', async () => {
    // Like the real script: its EXIT trap starts new docker calls once the TERM has come.
    const dir = tmp('hb-drill-stuck-');
    const pids = join(dir, 'pids');
    const script = join(dir, 'drill.sh');
    // Each stuck call is 60 s, past the test's own 40. The time limit's timers
    // are faked: its TERM is sent once the drill is in its step, its KILL once
    // the clean-up's call has begun, in that order however slow the machine;
    // the drill was settled by the KILL, as nothing else ends it (HB-1631).
    const began = join(dir, 'began');
    writeFileSync(script, `#!/bin/bash\ntrap 'exit 143' TERM\npids=${shellWord(pids)}\ntrap 'sleep 60 & echo $! >> "$pids"; wait $!' EXIT\nx=$(: > ${shellWord(began)}; sleep 60; echo done)\necho "$x"\n`);
    chmodSync(script, 0o700);
    process.env.HATCHABOT_DRILL_SCRIPT = script;
    let done: DrillRunState | undefined;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(startDrill(Date.now(), 'app', (s) => { done = s; }, 200, 500).status).toBe('running');
      await until('the drill to reach its long step', () => existsSync(began));
      await vi.advanceTimersByTimeAsync(200); // the time limit: the TERM
      // A whole line: `>>` makes the file before the echo writes the pid, and a
      // KILL between the two left it empty, read as pid 0, the test's own group.
      await until("the clean-up's docker call to begin", () => existsSync(pids) && /^\d+\n/.test(readFileSync(pids, 'utf8')));
      expect(done).toBeUndefined(); // the clean-up's call holds it
      await vi.advanceTimersByTimeAsync(500); // the KILL
    } finally { vi.useRealTimers(); }
    expect(done).toMatchObject({ status: 'error' });
    expect(done!.summary).toMatch(/was stopped[\s\S]*clean-up did not finish either/);
    const left = readFileSync(pids, 'utf8').trim().split('\n').map(Number);
    // Killed is gone or a zombie: once the group is killed, the call is
    // reparented, and only its new parent's wait removes it (HB-1676). A kill
    // that missed it leaves it running (state S), which still fails here.
    const stat = (pid: number) => { try { return readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return undefined; } };
    const state = (pid: number) => stat(pid)?.replace(/^.*\) /s, '').split(' ').slice(0, 2).join(' '); // "<state> <ppid>"
    const gone = (pid: number) => {
      try { process.kill(pid, 0); } catch { return true; }
      return process.platform === 'linux' && state(pid)?.startsWith('Z ') === true;
    };
    try {
      await until("the clean-up's stuck call to be killed", () => left.every(gone));
    } catch (err) {
      throw new Error(`${(err as Error).message}; left: ${left.map(pid => `${pid} ${state(pid) ?? '?'}`).join(', ')}`);
    }
  }, 40_000);

  const realTimeout = spawnSync('bash', ['-c', 'command -v timeout'], { encoding: 'utf8' }).stdout.trim();
  it.skipIf(!realTimeout)('a step that outlives the time limit (GNU timeout leaves the group) never settles the next drill: each ends once, as itself', async () => {
    const dir = tmp('hb-drill-late-');
    // Drill one: its restore step under a plain `timeout`, a process group of its
    // own, which the time limit's TERM and KILL never reach: it holds the output
    // open until the test lets it go. Drill two holds until it is let go too.
    const step = heldStep(dir, realTimeout), goTwo = join(dir, 'two-go');
    const one = join(dir, 'one.sh');
    writeFileSync(one, `#!/bin/bash\ntrap 'exit 143' TERM\nx="$(${step.line})"\n`);
    const two = join(dir, 'two.sh');
    writeFileSync(two, `#!/bin/bash\nn=0; until [ -e ${shellWord(goTwo)} ] || [ "$n" -ge 600 ]; do sleep 0.05; n=$((n + 1)); done\necho "drill two passed"\n`);
    chmodSync(one, 0o700); chmodSync(two, 0o700);
    const first: DrillRunState[] = [], second: DrillRunState[] = [];
    process.env.HATCHABOT_DRILL_SCRIPT = one;
    try {
      // Its time limit's timers faked, so its TERM and KILL come once the step has begun.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        startDrill(Date.now(), 'app', (s) => { first.push(s); }, 100, 200);
        await step.begun();
        await vi.advanceTimersByTimeAsync(300); // the TERM, then the KILL: drill one is settled
      } finally { vi.useRealTimers(); }
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({ status: 'error' });
      process.env.HATCHABOT_DRILL_SCRIPT = two;
      expect(startDrill(Date.now(), 'app', (s) => { second.push(s); }).status).toBe('running');
      // Drill one's step ends, its output with it, and the app reads that end: drill two is still running.
      step.release();
      await step.ended();
      await loopTurns();
      expect(drillRunState().status).toBe('running');
      expect(second).toEqual([]);
      writeFileSync(goTwo, '');
      await until('drill two to end', () => second.length === 1);
      expect(second[0]).toMatchObject({ status: 'ok', summary: 'drill two passed' });
      expect(first).toHaveLength(1);
    } finally {
      // Failed part-way, the test lets its held step and drill two go, and waits for the drill under way to end:
      // either, held on, would end inside a later test and change the drill state that test reads (HB-1631 review).
      step.release();
      writeFileSync(goTwo, '');
      await until('the drill this test started to end', () => drillRunState().status !== 'running');
    }
  }, 30_000);

  it('a drill cut off by a restart is recorded as failed, with what to do', async () => {
    const w = await world();
    const op = beginOperation(quietOperations(w.store), 'restore-drill', null, { trigger: 'scheduled' }, { hostId: 'h1' });
    newBootForTests();
    await w.routes!.resumeOperations();
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'failed' });
    expect(w.store.getOperation(op.id)!.outcome).toMatch(/interrupted by a restart.*run a drill again/);
  });
});
