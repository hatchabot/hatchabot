import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/store.js';
import { summarizeSourceUsage } from '../src/orchestrator/usage/sourceUsage.js';

/**
 * Settings → AI's tokens per source (an hour, 5 hours, a day, a week, and its
 * top agents) are summed from one read of the token samples (HB-2213). They
 * were read once more for every source and window. Those reads are kept here,
 * word for word, and held against the one that took their place, on made-up
 * households: the figures must be the same to the token.
 */

const HOUR = 3_600_000, DAY = 24 * HOUR;
const OWNER = 'owner-household', OTHER = 'owner-guest-house';
/** Half an hour into a month: every window reaches back over the month's edge. */
const NOW = Date.parse('2026-12-01T00:30:00.000Z');
const iso = (t: number) => new Date(t).toISOString();
const WINDOWS = [iso(NOW - HOUR), iso(NOW - 5 * HOUR), iso(NOW - DAY), iso(NOW - 7 * DAY)];

/** UsageStore.tokenIncreasesByAgent as it was in v2.211.1: one source, one window. */
function readPerSource(db: Database.Database, store: Store, profileId: string, fromIso: string, agentIds: Set<string>): Map<string, number> {
  const out = new Map<string, number>();
  if (!agentIds.size) return out;
  const rows = db.prepare(
    `SELECT agent_id, profile_id, at, total FROM token_samples WHERE agent_id IN (${[...agentIds].map(() => '?').join(',')})
       AND at >= COALESCE(
  (SELECT MAX(t2.at) FROM token_samples t2 WHERE t2.agent_id = token_samples.agent_id AND t2.at < ? AND t2.total > 0),
  (SELECT MAX(t3.at) FROM token_samples t3 WHERE t3.agent_id = token_samples.agent_id AND t3.at < ?),
  ?)
     ORDER BY agent_id, at`,
  ).all(...agentIds, fromIso, fromIso, fromIso) as Array<{ agent_id: string; profile_id: string | null; at: string; total: number }>;
  let prev: (typeof rows)[number] | undefined;
  for (const r of rows) {
    if (r.total === 0 && !!prev && prev.agent_id === r.agent_id && prev.total > 0) continue;
    if (prev && prev.agent_id === r.agent_id && r.profile_id === profileId && prev.profile_id === profileId && r.at >= fromIso) {
      out.set(r.agent_id, (out.get(r.agent_id) ?? 0) + (r.total > prev.total ? r.total - prev.total : 0));
    }
    prev = r;
  }
  for (const p of store.practiceUsageFor(agentIds, fromIso)) {
    if (p.profileId !== profileId) continue;
    const d = p.input + p.output + p.cacheRead + p.cacheWrite;
    if (d > 0) out.set(p.agentId, (out.get(p.agentId) ?? 0) + d);
  }
  return out;
}
/** UsageStore.firstTokenSampleAt as it was: one source. */
function firstPerSource(db: Database.Database, profileId: string, agentIds: Set<string>): string | undefined {
  return (db.prepare(`SELECT MIN(at) AS at FROM token_samples WHERE profile_id = ? AND agent_id IN (${[...agentIds].map(() => '?').join(',')})`)
    .get(profileId, ...agentIds) as { at: string | null }).at ?? undefined;
}

/** The same numbers for the same seed. */
function dice(seed: number) {
  let s = seed;
  return () => { s = (s * 1_103_515_245 + 12_345) % 2_147_483_648; return s / 2_147_483_648; };
}

/** Sources: two of the household's own, one another account shares with it, and one deleted since ('gone'). */
const SOURCES = ['plan', 'key', 'shared', 'gone'];
const AGENTS: Array<[string, string]> = [['a1', OWNER], ['a2', OWNER], ['a3', OWNER], ['a4', OWNER], ['a5', OWNER], ['a6', OWNER], ['b1', OTHER], ['b2', OTHER]];

function household(seed: number) {
  const db = new Database(':memory:'), store = new Store(db), roll = dice(seed);
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: iso(NOW) });
  for (const id of SOURCES) store.insertAIProfile({ id, ownerId: id === 'shared' ? OTHER : OWNER, name: id, vendor: 'anthropic', kind: id === 'plan' ? 'subscription' : 'api_key', model: 'claude-opus-4-8', secretRef: `ai/${id}`, createdAt: iso(NOW), ...(id === 'shared' ? { shared: true } : {}) } as never);
  const pick = <T,>(of: T[]) => of[Math.floor(roll() * of.length)]!;
  const seen = { changes: 0, zeros: 0, drops: 0, practice: 0, before: 0 };
  for (const [id, ownerId] of AGENTS) {
    store.insertAgent({ id, ownerId, name: `Agent ${id}`, slug: id, state: 'RUNNING', aiProfileId: 'plan', hostId: 'h1', runtimeRef: `mock://${id}`, persona: '', sharedMemory: true, createdAt: iso(NOW - 30 * DAY), updatedAt: iso(NOW) } as never);
    // a5 is new (its counter opens with zeros), a6 has one reading, from before every window, and nothing since.
    let source = pick(SOURCES), total = id === 'a5' ? 0 : 1_000_000 + Math.floor(roll() * 1_000_000);
    if (id === 'a6') { store.addTokenSample(id, source, iso(NOW - 7.5 * DAY), total); continue; }
    for (let t = NOW - (id === 'a5' ? 3 * HOUR : 8 * DAY); t <= NOW; t += Math.floor((2 + roll() * (id === 'a5' ? 10 : 90)) * 60_000)) {
      if (roll() < 0.08) { source = pick(SOURCES); seen.changes++; }
      const what = roll();
      if (what < 0.06) { store.addTokenSample(id, source, iso(t), 0); seen.zeros++; continue; } // read while its container stopped
      if (what < 0.10) { total = Math.floor(total / 2); seen.drops++; } // a session removed
      else if (what < 0.85 && (id !== 'a5' || t > NOW - 2.5 * HOUR)) total += Math.floor(roll() * 50_000);
      store.addTokenSample(id, source, iso(t), total);
      if (t < NOW - 7 * DAY) seen.before++;
    }
  }
  // One reading to the millisecond at each window's start.
  for (const from of WINDOWS) store.addTokenSample('a1', 'plan', from, (total1(store, from) ?? 0) + 777);
  for (let k = 0; k < 40; k++) {
    const refused = roll() < 0.2, n = () => (refused ? 0 : Math.floor(roll() * 9_000));
    const at = NOW - Math.floor(roll() * 9 * DAY);
    store.addPracticeUsage([{ agentId: pick(AGENTS)[0], run: `run-${k}`, model: 'claude-opus-4-8', ...(roll() < 0.1 ? {} : { profileId: pick(SOURCES) }), at: iso(at), day: iso(at).slice(0, 10), skill: 'gardening', status: 'completed', calls: 2, input: n(), output: n(), cacheRead: n(), cacheWrite: n(), usd: 0.1, unpricedTokens: 0 } as never]);
    seen.practice++;
  }
  store.deleteAIProfile('gone');
  return { db, store, seen };
}
const total1 = (store: Store, before: string) => store.latestTokenTotalBefore('a1', before);

describe("a source's tokens, summed from one read of the samples (HB-2213)", () => {
  const seeds = Array.from({ length: 25 }, (_, i) => 1000 + 7 * i);

  it('are to the token what one read per source and window gave: changes of source, zeros, drops, practice, a deleted source, two accounts', () => {
    const all = { changes: 0, zeros: 0, drops: 0, practice: 0, before: 0 };
    let compared = 0;
    for (const seed of seeds) {
      const { db, store, seen } = household(seed);
      for (const k of Object.keys(all) as Array<keyof typeof all>) all[k] += seen[k];
      for (const owner of [OWNER, OTHER]) {
        const ids = new Set(AGENTS.filter(([, o]) => o === owner).map(([id]) => id));
        const now = store.tokenIncreases(WINDOWS, ids), first = store.firstTokenSampleAt(ids);
        for (const source of [...SOURCES, 'never-used']) {
          WINDOWS.forEach((from, i) => {
            const was = Object.fromEntries([...readPerSource(db, store, source, from, ids)].sort());
            expect(Object.fromEntries([...(now[i]!.get(source) ?? [])].sort()), `seed ${seed}, ${owner}, ${source} since ${from}`).toEqual(was);
            compared += Object.values(was).filter((n) => n > 0).length;
          });
          expect(first.get(source), `seed ${seed}, ${source} counted since`).toBe(firstPerSource(db, source, ids));
        }
      }
      db.close();
    }
    // The households held each case, and there was something to compare.
    expect(Math.min(...Object.values(all))).toBeGreaterThan(20);
    expect(compared).toBeGreaterThan(1000);
  });

  it('stand in their own place on the page: each window, the top agents, since when they are counted', () => {
    for (const seed of seeds) {
      const { db, store } = household(seed);
      for (const owner of [OWNER, OTHER]) {
        const ids = new Set(AGENTS.filter(([, o]) => o === owner).map(([id]) => id));
        const page = summarizeSourceUsage(store, owner, NOW);
        expect(page.map((s) => s.id).sort()).toEqual(owner === OWNER ? ['key', 'plan', 'shared'] : ['shared']);
        for (const s of page) {
          const [h1, h5, h24, d7] = WINDOWS.map((from) => readPerSource(db, store, s.id, from, ids));
          const sum = (m?: Map<string, number>) => [...(m?.values() ?? [])].reduce((a, n) => a + n, 0);
          expect([s.window1h.tokens, s.window5h.tokens, s.window24h.tokens, s.window7d.tokens], `seed ${seed}, ${s.id}`).toEqual([sum(h1), sum(h5), sum(h24), sum(d7)]);
          expect(s.tokensSince).toBe(firstPerSource(db, s.id, ids));
          for (const a of s.topAgents) expect(a.tokens, `seed ${seed}, ${s.id}, ${a.name}`).toBe(d7!.get(a.name.replace('Agent ', '')) ?? 0);
        }
      }
      db.close();
    }
  });
});

describe('the cost of a source more', () => {
  /** How often the token samples are read for one answer, with this many sources. */
  const readsWith = (sources: number) => {
    const statements: string[] = [];
    const store = new Store(new Database(':memory:', { verbose: (sql) => { statements.push(String(sql)); } }));
    for (let k = 0; k < sources; k++) store.insertAIProfile({ id: `s${k}`, ownerId: OWNER, name: `Source ${k}`, vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: `ai/s${k}`, createdAt: iso(NOW) } as never);
    for (let i = 0; i < 12; i++) {
      store.insertAgent({ id: `c${i}`, ownerId: OWNER, name: `Agent ${i}`, slug: `c${i}`, state: 'RUNNING', aiProfileId: `s${i % sources}`, hostId: 'h1', runtimeRef: `mock://c${i}`, persona: '', sharedMemory: true, createdAt: iso(NOW), updatedAt: iso(NOW) } as never);
      for (let k = 0; k < 4; k++) store.addTokenSample(`c${i}`, `s${i % sources}`, iso(NOW - k * HOUR), 10_000 - k * 1000);
    }
    statements.length = 0;
    const page = summarizeSourceUsage(store, OWNER, NOW);
    expect(page.map((s) => s.window5h.tokens).reduce((a, n) => a + n, 0)).toBe(12 * 3000);
    return statements.filter((sql) => /\btoken_samples\b/.test(sql)).length;
  };

  it('is no further read of the token samples: they are every agent\'s, eight days of them, and the server waits for each read (HB-2213)', () => {
    const one = readsWith(1);
    expect(one).toBeGreaterThan(0);
    expect({ sources: 12, reads: readsWith(12) }).toEqual({ sources: 12, reads: one });
  });
});
