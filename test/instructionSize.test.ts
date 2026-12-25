import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished } from 'vitest';
import { testWorld } from './helpers/testWorld.js';
import { world as usageWorld } from './helpers/usageWorld.js';
import { totalOf } from './helpers/usageFake.js';
import { onCommand, onShell } from './helpers/modelCommands.js';
import { usageReaderFixture } from './helpers/usageReader.js';
import { USAGE_READER_SCRIPT, type TokenHealthRaw } from '../src/orchestrator/usage/usage.js';
import { Store } from '../src/store/store.js';
import { sampleAgentUsage } from '../src/orchestrator/usage/sourceUsage.js';
import { buildTokenHealth, injectedSize, INSTRUCTION_FILES, instructionAlertOf, instructionClearHolds, instructionClearOf, instructionPressure, promptFiles, promptLimits, THRESHOLDS } from '../src/orchestrator/usage/tokenHealth.js';
import { capsUserMd } from '../src/openclaw/compatibility.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';

/**
 * HB-0518: an agent's instruction files (AGENTS.md above all, and the files
 * OpenClaw puts in every turn together) near or past what OpenClaw takes of
 * them are said under the agent's Alerts and once on its trail, from the
 * usage pass's reading of their sizes; nothing writes into the agent's files.
 * The figures are OpenClaw 2026.9.8's own (its npm package: bootstrap.ts
 * DEFAULT_BOOTSTRAP_MAX_CHARS 20,000, DEFAULT_BOOTSTRAP_TOTAL_MAX_CHARS
 * 60,000, USER_BOOTSTRAP_MAX_CHARS 4,000, resolveBootstrapCharLimit: the
 * agent's entry, then the defaults; bootstrap-budget.ts
 * DEFAULT_BOOTSTRAP_NEAR_LIMIT_RATIO 0.85, near at ceil(limit × 0.85) of
 * content.trimEnd()). Made-up agents and sizes.
 */

const OWNER = 'user-owner';
const PINNED = '2026.9.8';
const LINE_18400 = 'its AGENTS.md has 18,400 characters, near the 20,000 of it OpenClaw puts in every turn — shorten it under Files, or ask the agent to move what it rarely needs into another file';

describe("OpenClaw's figures", () => {
  it("are the pinned OpenClaw's: 20,000 a file, 4,000 of USER.md, 60,000 in all, near at 85%; a positive number set in openclaw.json instead", () => {
    expect(THRESHOLDS).toMatchObject({ bootstrapMaxChars: 20_000, userMdMaxChars: 4_000, bootstrapTotalMaxChars: 60_000, bootstrapNearShare: 0.85 });
    // USER.md's own cap is in 2026.9.7 and 2026.9.8, not in 2026.6.11; an unknown label gets the general one.
    expect([capsUserMd('2026.9.8'), capsUserMd('2026.9.7'), capsUserMd('2026.9.6'), capsUserMd('2026.6.11'), capsUserMd(undefined)]).toEqual([true, true, false, false, false]);
    expect(promptLimits(PINNED)).toEqual({ max: 20_000, userMd: 4_000, total: 60_000 });
    expect(promptLimits(PINNED, { max: 10_000.7, total: 30_000 })).toEqual({ max: 10_000, userMd: 4_000, total: 30_000 });
    expect(promptLimits(PINNED, { max: 3_000 })).toEqual({ max: 3_000, userMd: 3_000, total: 60_000 });
    expect(promptLimits('2026.6.11', { max: 0, total: 'many' })).toEqual({ max: 20_000, userMd: 20_000, total: 60_000 });
    expect(injectedSize({ 'USER.md': 5_000 }, PINNED)).toEqual({ chars: 4_000, truncated: ['USER.md'] });
    expect(injectedSize({ 'USER.md': 5_000 }, '2026.6.11')).toEqual({ chars: 5_000, truncated: [] });
    expect(injectedSize({ 'AGENTS.md': 11_000 }, PINNED, { limits: { max: 10_000 } })).toEqual({ chars: 10_000, truncated: ['AGENTS.md'] });
  });

  it('the files OpenClaw loads: BOOTSTRAP.md only while setup is pending; TOOLS.md and HEARTBEAT.md only on an OpenClaw that still reads them', () => {
    const files = { 'AGENTS.md': 1_000, 'BOOTSTRAP.md': 2_000, 'TOOLS.md': 3_000, 'HEARTBEAT.md': 4_000 };
    expect(promptFiles(files, PINNED)).toEqual({ 'AGENTS.md': 1_000 });
    expect(promptFiles(files, PINNED, { pending: true })).toEqual({ 'AGENTS.md': 1_000, 'BOOTSTRAP.md': 2_000 });
    expect(promptFiles(files, '2026.6.11')).toEqual({ 'AGENTS.md': 1_000, 'TOOLS.md': 3_000, 'HEARTBEAT.md': 4_000 });
    const none = { 'AGENTS.md': 1_000 };
    expect(promptFiles(none, PINNED)).toBe(none);
  });
});

describe('an instruction file near what OpenClaw takes of it', () => {
  it('AGENTS.md from 17,000 characters, as OpenClaw\'s own doctor says "near"; at 20,000 still whole; past it, the agent sees only part of it', () => {
    expect(instructionPressure({ 'AGENTS.md': 16_999, 'SOUL.md': 900 }, PINNED)).toBeUndefined();
    expect(instructionPressure({ 'AGENTS.md': 17_000 }, PINNED)).toMatchObject({ key: 'AGENTS.md:near', files: [{ chars: 17_000, over: false }] });
    const near = instructionPressure({ 'AGENTS.md': 18_400, 'SOUL.md': 900 }, PINNED)!;
    expect(near).toMatchObject({ files: [{ name: 'AGENTS.md', chars: 18_400, limit: 20_000, over: false }], key: 'AGENTS.md:near' });
    expect(near.total).toBeUndefined();
    expect(near.line).toBe(LINE_18400);
    expect(instructionPressure({ 'AGENTS.md': 20_000 }, PINNED)).toMatchObject({ key: 'AGENTS.md:near', files: [{ over: false }] });
    expect(instructionPressure({ 'AGENTS.md': 20_001 }, PINNED)).toMatchObject({ key: 'AGENTS.md:over' });
    const over = instructionPressure({ 'AGENTS.md': 23_100 }, PINNED)!;
    expect(over.key).toBe('AGENTS.md:over');
    expect(over.line).toContain('its AGENTS.md has 23,100 characters, past the 20,000 of it OpenClaw puts in every turn, so the agent sees only part of it');
  });

  it('a limit set in openclaw.json is the one: 11,000 characters past a 10,000 limit, USER.md at the smaller of it and 4,000', () => {
    expect(instructionPressure({ 'AGENTS.md': 11_000 }, PINNED)).toBeUndefined();
    expect(instructionPressure({ 'AGENTS.md': 11_000 }, PINNED, { limits: { max: 10_000 } })).toMatchObject({ key: 'AGENTS.md:over', files: [{ limit: 10_000 }] });
    expect(instructionPressure({ 'USER.md': 2_600 }, PINNED, { limits: { max: 3_000 } })).toMatchObject({ key: 'USER.md:near', files: [{ limit: 3_000 }] });
    expect(instructionPressure({ 'AGENTS.md': 9_000, 'SOUL.md': 9_000, 'MEMORY.md': 9_000 }, PINNED, { limits: { total: 30_000 } })).toMatchObject({ key: 'total:near', total: { chars: 27_000, limit: 30_000 } });
  });

  it('all of them together from 51,000 of the 60,000, each counted at most at its own limit: said alone when no file is near its own', () => {
    const files = { 'AGENTS.md': 16_000, 'MEMORY.md': 16_000, 'SOUL.md': 16_000, 'IDENTITY.md': 3_000 };
    const p = instructionPressure(files, PINNED)!;
    expect(p.files).toEqual([]);
    expect(p).toMatchObject({ key: 'total:near', total: { chars: 51_000, limit: 60_000, over: false } });
    expect(p.line).toBe('its instruction files come to 51,000 characters with each cut to its own limit, near the 60,000 OpenClaw puts in every turn in all — shorten them under Files, or ask the agent to move what it rarely needs into another file');
    expect(instructionPressure({ ...files, 'IDENTITY.md': 2_999 }, PINNED)).toBeUndefined();
    // Past its own limit, a file counts at its limit: 25,000 + 30,000 come to 40,000, not 55,000.
    expect(instructionPressure({ 'AGENTS.md': 25_000, 'MEMORY.md': 30_000 }, PINNED)!.total).toBeUndefined();
    expect(instructionPressure({ 'AGENTS.md': 16_000, 'MEMORY.md': 16_000, 'SOUL.md': 16_000, 'IDENTITY.md': 16_000 }, PINNED)!.total).toEqual({ chars: 64_000, limit: 60_000, over: true });
  });

  it('what was said is held down to 80% of its limit, a file or the whole; what was not is said from 85% (HB-1977)', () => {
    expect(THRESHOLDS.bootstrapClearShare).toBe(0.8);
    expect(instructionPressure({ 'MEMORY.md': 16_800 }, PINNED)).toBeUndefined();
    expect(instructionPressure({ 'MEMORY.md': 16_800 }, PINNED, { said: 'MEMORY.md:near' })).toMatchObject({ key: 'MEMORY.md:near', files: [{ chars: 16_800 }] });
    // Said past the limit, now within it: near, as it is.
    expect(instructionPressure({ 'MEMORY.md': 16_000 }, PINNED, { said: 'MEMORY.md:over' })).toMatchObject({ key: 'MEMORY.md:near' });
    expect(instructionPressure({ 'MEMORY.md': 15_999 }, PINNED, { said: 'MEMORY.md:near' })).toBeUndefined();
    // Only the files said are held: AGENTS.md at 84% beside a said MEMORY.md is not.
    expect(instructionPressure({ 'MEMORY.md': 16_800, 'AGENTS.md': 16_800 }, PINNED, { said: 'MEMORY.md:near' })).toMatchObject({ key: 'MEMORY.md:near' });
    // The whole: 49,000 of 60,000 is near only once said; USER.md held at 80% of its own 4,000.
    const each = { 'AGENTS.md': 16_000, 'SOUL.md': 16_000, 'IDENTITY.md': 16_000, 'USER.md': 1_000 };
    expect(instructionPressure(each, PINNED)).toBeUndefined();
    expect(instructionPressure(each, PINNED, { said: 'total:near' })).toMatchObject({ key: 'total:near', files: [] });
    expect(instructionPressure({ 'USER.md': 3_200 }, PINNED, { said: 'USER.md:near' })).toMatchObject({ key: 'USER.md:near' });
    expect(instructionPressure({ 'USER.md': 3_199 }, PINNED, { said: 'USER.md:near' })).toBeUndefined();
    // instructionAlertOf passes what was said on.
    expect(instructionAlertOf({ fv: 2, ocv: PINNED, files: { kitchen: { 'MEMORY.md': 16_800 } } }, 'kitchen', 'MEMORY.md:near')).toMatchObject({ key: 'MEMORY.md:near' });
    expect(instructionAlertOf({ fv: 2, ocv: PINNED, files: { kitchen: { 'MEMORY.md': 16_800 } } }, 'kitchen')).toBeUndefined();
  });

  it('the key names the files by name: two near files that swap places are the same finding', () => {
    const a = instructionPressure({ 'AGENTS.md': 18_100, 'MEMORY.md': 18_000 }, PINNED)!;
    const b = instructionPressure({ 'AGENTS.md': 18_000, 'MEMORY.md': 18_100 }, PINNED)!;
    expect(a.files.map((f) => f.name)).toEqual(['AGENTS.md', 'MEMORY.md']);
    expect(b.files.map((f) => f.name)).toEqual(['MEMORY.md', 'AGENTS.md']);
    expect(a.key).toBe('AGENTS.md:near,MEMORY.md:near');
    expect(b.key).toBe(a.key);
  });

  it('USER.md near its own 4,000 on an OpenClaw that caps it; TOOLS.md and HEARTBEAT.md where OpenClaw reads them; BOOTSTRAP.md while setup is pending', () => {
    expect(instructionPressure({ 'USER.md': 3_400 }, PINNED)).toMatchObject({ key: 'USER.md:near', files: [{ limit: 4_000 }] });
    expect(instructionPressure({ 'USER.md': 3_400 }, '2026.6.11')).toBeUndefined();
    expect(instructionPressure({ 'TOOLS.md': 19_000, 'HEARTBEAT.md': 19_000 }, PINNED)).toBeUndefined();
    expect(instructionPressure({ 'TOOLS.md': 19_000, 'HEARTBEAT.md': 19_000 }, '2026.6.11')).toMatchObject({ key: 'HEARTBEAT.md:near,TOOLS.md:near' });
    expect(instructionPressure({ 'BOOTSTRAP.md': 25_000 }, PINNED)).toBeUndefined();
    // A new workspace: 40,000 in the others and 15,000 in BOOTSTRAP.md come to 55,000.
    const pending = { 'AGENTS.md': 15_000, 'SOUL.md': 15_000, 'MEMORY.md': 10_000, 'BOOTSTRAP.md': 15_000 };
    expect(instructionPressure(pending, PINNED)).toBeUndefined();
    expect(instructionPressure(pending, PINNED, { pending: true })).toMatchObject({ key: 'total:near', total: { chars: 55_000 } });
  });

  it('a file over 1 MB, given in bytes, is said as such, never as so many characters', () => {
    const p = instructionPressure({ 'AGENTS.md': 2_000_000 }, PINNED, { overMb: ['AGENTS.md'] })!;
    expect(p.key).toBe('AGENTS.md:over');
    expect(p.line).toMatch(/^its AGENTS\.md is over 1 MB, past the 20,000 characters of it OpenClaw puts in every turn, so the agent sees only part of it/);
    expect(p.line).not.toContain('2,000,000');
  });

  it("a reading is read for the agent's own directory only, and only from a reader that counts as OpenClaw does", () => {
    const reading = { fv: 2 as const, files: { kitchen: { 'AGENTS.md': 18_000 }, garden: { 'AGENTS.md': 500, 'BOOTSTRAP.md': 50_000 } }, ocv: PINNED, pending: ['kitchen'], lim: { garden: { total: 24_000 } } };
    expect(instructionAlertOf(reading, 'kitchen')).toMatchObject({ key: 'AGENTS.md:near' });
    expect(instructionAlertOf(reading, 'garden')).toBeUndefined();
    expect(instructionAlertOf({ ...reading, pending: ['garden'] }, 'garden')).toMatchObject({ key: 'BOOTSTRAP.md:over,total:near' });
    expect(instructionAlertOf(reading, 'orchard')).toBeUndefined();
    expect(instructionAlertOf(undefined, 'kitchen')).toBeUndefined();
    // Before this release the reader counted bytes, or trailing blanks: nothing until it reads again.
    const { fv: _fv, ...older } = reading;
    expect(instructionAlertOf(older, 'kitchen')).toBeUndefined();
  });

  it("only the files the reader reads, with numbers, are said: a name from the agent's container is not (release review of wave 4)", () => {
    // The reader's own list, in its order, is the list an alert may say.
    expect(USAGE_READER_SCRIPT).toContain(`for (const name of ${JSON.stringify([...INSTRUCTION_FILES]).replace(/,/g, ', ')})`);
    const made = { fv: 2 as const, ocv: PINNED, files: { kitchen: { 'Open https://example.invalid now.md': 19_500, 'AGENTS.md': 100 } }, fover: { kitchen: ['Open https://example.invalid now.md'] } };
    expect(instructionAlertOf(made, 'kitchen')).toBeUndefined();
    const notNumbers = { fv: 2 as const, ocv: PINNED, files: { kitchen: { 'AGENTS.md': '19500' as unknown as number } } };
    expect(instructionAlertOf(notNumbers, 'kitchen')).toBeUndefined();
    // Beside a real one, the made-up name adds nothing to the total or the line.
    const beside = { fv: 2 as const, ocv: PINNED, files: { kitchen: { 'AGENTS.md': 18_000, 'Read me.md': 50_000 } } };
    const al = instructionAlertOf(beside, 'kitchen')!;
    expect(al.key).toBe('AGENTS.md:near');
    expect(al.line).not.toContain('Read me');
  });
});

/** A token health reading with only its instruction files (the rest empty), as this release's reader gives it. */
function reading(files: Record<string, Record<string, number>>, more: Partial<TokenHealthRaw> = {}): TokenHealthRaw {
  return {
    v: 1, since: 0, conv: { calls: 0, p50: 0, p90: 0, max: 0, over100k: 0 }, main: {}, top: [],
    cache: { first5: [0, 0, 0], firstCold: [0, 0, 0], inside: [0, 0, 0] }, split: { chat: {}, followup: {}, scheduled: {} }, jobTokens: {},
    thinking: { calls: 0, of: 0 }, cfg: null, files, ocv: PINNED, fv: 2, fover: {}, pending: [], lim: {}, compactions: { n: 0, last: 0, before: 0 }, jobs: null, ingress: null, big: [], guard: [], streaks: [],
    ...more,
  };
}

describe("the agent's Alerts", () => {
  it('the owner sees one for an agent near the limit, from the stored reading; not for one with room, an archived one, a reading of another directory or an older reader; a member never', async () => {
    const { store, f, register } = testWorld();
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-5', secretRef: 'ai/p1', createdAt: 'now' });
    for (const id of ['meal-planner', 'homework-helper', 'garden-log', 'old-recipes', 'chore-chart', 'reading-list']) {
      store.insertAgent({ id, ownerId: OWNER, name: id, slug: id, state: id === 'old-recipes' ? 'ARCHIVED' : 'STOPPED', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    }
    store.insertMembership({ id: 'm1', agentId: 'meal-planner', userId: 'user-guest', role: 'user', status: 'active' } as any);
    const at = '2026-12-20T10:00:00.000Z';
    store.setTokenHealth('meal-planner', reading({ 'meal-planner': { 'AGENTS.md': 18_400, 'SOUL.md': 900 } }), at);
    store.setTokenHealth('homework-helper', reading({ 'homework-helper': { 'AGENTS.md': 6_000 } }), at);
    store.setTokenHealth('old-recipes', reading({ 'old-recipes': { 'AGENTS.md': 30_000 } }), at);
    // A reading of another directory only: says nothing of this one.
    store.setTokenHealth('chore-chart', reading({ 'meal-planner': { 'AGENTS.md': 30_000 } }), at);
    // A reading from before this release: its numbers may be bytes.
    const { fv: _fv, ...older } = reading({ 'reading-list': { 'AGENTS.md': 30_000 } });
    store.setTokenHealth('reading-list', older, at);
    // A reading that is not JSON is no alert, and does not stop the list.
    (store as any).db.prepare(`INSERT INTO agent_token_health (agent_id, health, at) VALUES (?, ?, ?)`).run('garden-log', '{not json', 'now');
    await register();
    const list = (await f.inject({ method: 'GET', url: '/v1/agents', headers: { 'x-hatchabot-owner': OWNER } })).json() as Array<Record<string, any>>;
    expect(list.find((a) => a.id === 'meal-planner')!.instructionSize).toEqual({ key: 'AGENTS.md:near', line: LINE_18400 });
    for (const id of ['homework-helper', 'garden-log', 'old-recipes', 'chore-chart', 'reading-list']) {
      expect(list.find((a) => a.id === id), id).toBeDefined();
      expect(list.find((a) => a.id === id)!.instructionSize, id).toBeUndefined();
    }
    const guest = (await f.inject({ method: 'GET', url: '/v1/agents', headers: { 'x-hatchabot-owner': 'user-guest' } })).json() as Array<Record<string, any>>;
    const seen = guest.find((a) => a.id === 'meal-planner');
    expect(seen).toBeDefined();
    expect(seen!.instructionSize).toBeUndefined();
  });

  it('a file said near stays under Alerts until under 80% of its limit, as the trail holds it; one never said shows from 85% (HB-1977)', async () => {
    const { store, f, register } = testWorld();
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-5', secretRef: 'ai/p1', createdAt: 'now' });
    for (const id of ['meal-planner', 'garden-log', 'chore-chart']) {
      store.insertAgent({ id, ownerId: OWNER, name: id, slug: id, state: 'STOPPED', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    }
    const at = '2026-12-20T10:00:00.000Z';
    // Trimmed from 86% to 84% of 20,000 since it was said: still near.
    store.setTokenHealth('meal-planner', reading({ 'meal-planner': { 'MEMORY.md': 16_800 } }), at);
    store.setAgentHold('meal-planner', 'instruction-alert', 'MEMORY.md:near');
    // The same 84%, never said: no Alert.
    store.setTokenHealth('garden-log', reading({ 'garden-log': { 'MEMORY.md': 16_800 } }), at);
    // Said, then under 80%: no Alert (the next pass lets the hold go).
    store.setTokenHealth('chore-chart', reading({ 'chore-chart': { 'MEMORY.md': 15_999 } }), at);
    store.setAgentHold('chore-chart', 'instruction-alert', 'MEMORY.md:near');
    await register();
    const list = (await f.inject({ method: 'GET', url: '/v1/agents', headers: { 'x-hatchabot-owner': OWNER } })).json() as Array<Record<string, any>>;
    expect(list.find((a) => a.id === 'meal-planner')!.instructionSize).toMatchObject({ key: 'MEMORY.md:near' });
    expect(list.find((a) => a.id === 'meal-planner')!.instructionSize.line).toMatch(/^its MEMORY\.md has 16,800 characters, near the 20,000/);
    expect(list.find((a) => a.id === 'garden-log')!.instructionSize).toBeUndefined();
    expect(list.find((a) => a.id === 'chore-chart')!.instructionSize).toBeUndefined();
  });

  it("the token steward counts the same way: a stored 5,000-character USER.md is 4,000 of it on the pinned OpenClaw, and a limit set is the one", async () => {
    const { store, f, register } = testWorld();
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-5', secretRef: 'ai/p1', createdAt: 'now' });
    for (const id of ['meal-planner', 'garden-log']) {
      store.insertAgent({ id, ownerId: OWNER, name: id, slug: id, state: 'STOPPED', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    }
    store.setTokenHealth('meal-planner', reading({ 'meal-planner': { 'AGENTS.md': 1_000, 'USER.md': 5_000 } }), '2026-12-20T10:00:00.000Z');
    store.setTokenHealth('garden-log', reading({ 'garden-log': { 'AGENTS.md': 11_000, 'BOOTSTRAP.md': 2_000 } }, { pending: ['garden-log'], lim: { 'garden-log': { max: 10_000 } } }), '2026-12-20T10:00:00.000Z');
    await register();
    const rows = ((await f.inject({ method: 'GET', url: '/v1/token-health', headers: { 'x-hatchabot-owner': OWNER } })).json() as { rows: Array<{ id: string; instructions?: Record<string, unknown> }> }).rows;
    expect(rows.find((r) => r.id === 'meal-planner')!.instructions).toMatchObject({ injectedChars: 5_000, truncated: ['USER.md'] });
    expect(rows.find((r) => r.id === 'garden-log')!.instructions).toMatchObject({ files: { 'AGENTS.md': 11_000, 'BOOTSTRAP.md': 2_000 }, injectedChars: 12_000, truncated: ['AGENTS.md'] });
    expect(buildTokenHealth(store, OWNER, { agentId: 'meal-planner' }).rows[0]!.instructions!.injectedChars).toBe(5_000);
  });
});

describe("the usage pass and the agent's trail", () => {
  /** The usage world with the reader's answer set per pass (onShell): what it was asked is kept, and nothing else may run. */
  async function passes(db?: Database.Database) {
    const w = await usageWorld(db);
    const { store, provider, deps } = w;
    let answer: TokenHealthRaw = reading({ x: {} });
    const shells: string[] = [], commands: string[][] = [];
    const reader = Buffer.from(USAGE_READER_SCRIPT, 'utf8').toString('base64');
    onShell(provider, async (_ref, script) => {
      shells.push(script.includes(reader) ? 'usage-reader' : script);
      return { code: 0, stdout: JSON.stringify({ ...totalOf(10), health: answer }), stderr: '' };
    });
    onCommand(provider, (argv) => { commands.push(argv); });
    const written = provider.written.length;
    /** A pass whose reader read these sizes of the agent's files (`more`: the rest of its reading, such as a limit set or a file it could not read). */
    const pass = async (files: Record<string, number>, at: string, more: Partial<TokenHealthRaw> = {}, on: typeof deps = deps) => {
      answer = reading({ x: files }, more);
      await sampleAgentUsage(on, on.store.getAgent('x')!, Date.parse(at));
    };
    const said = () => store.listEvents(['x'], 50).filter((e) => e.event === 'instructions.near_limit');
    const onlyRead = () => {
      expect(shells.length).toBeGreaterThan(0);
      expect(shells.every((s) => s === 'usage-reader'), shells.join('\n')).toBe(true);
      expect(commands).toEqual([]);
      expect(provider.written.length).toBe(written);
    };
    return { ...w, pass, said, onlyRead };
  }

  it('says it once when the files come near, again only when the finding changes; two files trading places is no change; only reads the agent', async () => {
    const { store, pass, said, onlyRead } = await passes();
    await pass({ 'AGENTS.md': 9_000 }, '2026-12-20T10:00:00Z');
    expect(said()).toEqual([]);
    await pass({ 'AGENTS.md': 18_400 }, '2026-12-20T10:10:00Z');
    expect(said()).toHaveLength(1);
    expect(said()[0]!.detail).toEqual({ key: 'AGENTS.md:near', line: LINE_18400 });
    expect(eventLabel(said()[0]!.event, said()[0]!.detail as Record<string, unknown>)).toBe(LINE_18400.charAt(0).toUpperCase() + LINE_18400.slice(1));
    // The same finding at the next pass, a little larger: not said again.
    await pass({ 'AGENTS.md': 18_700 }, '2026-12-20T10:20:00Z');
    expect(said()).toHaveLength(1);
    // Two files near, then trading places: said once.
    await pass({ 'AGENTS.md': 18_100, 'MEMORY.md': 18_000 }, '2026-12-20T10:30:00Z');
    await pass({ 'AGENTS.md': 18_000, 'MEMORY.md': 18_100 }, '2026-12-20T10:40:00Z');
    expect(said()).toHaveLength(2);
    // Past it now: said again.
    await pass({ 'AGENTS.md': 21_000 }, '2026-12-20T10:50:00Z');
    expect(said()).toHaveLength(3);
    expect(store.usage.instructionSizes(['x']).get('x')).toMatchObject({ files: { x: { 'AGENTS.md': 21_000 } }, ocv: PINNED, fv: 2 });
    onlyRead();
  });

  it('an upgrade says a finding its reading already had, with an empty trail; a pass that failed before saying it says it at the next', async () => {
    const { store, pass, said } = await passes();
    // Stored by the release before: a near reading, nothing on the trail, nothing said.
    const { fv: _fv, ...older } = reading({ x: { 'AGENTS.md': 18_400 } });
    store.setTokenHealth('x', older, '2026-12-19T10:00:00.000Z');
    await pass({ 'AGENTS.md': 18_400 }, '2026-12-20T10:00:00Z');
    expect(said()).toHaveLength(1);
    // The trail refuses the line once: the reading is not kept either, and the next pass says it.
    await pass({ 'AGENTS.md': 9_000 }, '2026-12-20T10:10:00Z');
    const record = store.recordEvent.bind(store);
    let refuse = true;
    store.recordEvent = (id, event, detail, keep) => {
      if (refuse && event === 'instructions.near_limit') { refuse = false; throw new Error('disk full'); }
      record(id, event, detail, keep);
    };
    await pass({ 'AGENTS.md': 19_000 }, '2026-12-20T10:20:00Z').catch(() => {});
    expect(refuse).toBe(false);
    expect(said()).toHaveLength(1);
    expect(store.usage.instructionSizes(['x']).get('x')!.files.x).toEqual({ 'AGENTS.md': 9_000 });
    await pass({ 'AGENTS.md': 19_000 }, '2026-12-20T10:30:00Z');
    expect(said()).toHaveLength(2);
  });

  it('a Clear from Alerts goes with a finding that ends, so the same finding coming back shows; the rest of the Clear stands', async () => {
    const { store, pass, said } = await passes();
    await pass({ 'AGENTS.md': 18_000 }, '2026-12-20T10:00:00Z');
    // The owner clears it (the app's fingerprint: its Alerts keys, sorted, one a line).
    store.setAgentAttentionAck('x', 'instructions:AGENTS.md:near\nrestart:3');
    await pass({ 'AGENTS.md': 18_200 }, '2026-12-20T10:10:00Z');
    expect(store.getAgent('x')!.attentionAck).toBe('instructions:AGENTS.md:near\nrestart:3');
    // Shortened below 16,000 (80%, HB-1977): the finding ends, and its Clear with it.
    await pass({ 'AGENTS.md': 15_999 }, '2026-12-20T10:20:00Z');
    expect(store.getAgent('x')!.attentionAck).toBe('restart:3');
    // Grown back: on the trail again, and nothing cleared hides it.
    await pass({ 'AGENTS.md': 18_000 }, '2026-12-20T10:30:00Z');
    expect(said()).toHaveLength(2);
    expect(store.getAgent('x')!.attentionAck).toBe('restart:3');
  });

  it('a file kept trimmed around 85% is one finding: it ends only under 80%, and the Clear stays while the same files are said (HB-1977)', async () => {
    const { store, pass, said, onlyRead } = await passes();
    // MEMORY.md at 86%, then trimmed to 84%, grown to 86%, trimmed to 80% exactly: one finding throughout.
    await pass({ 'MEMORY.md': 17_200 }, '2026-12-20T10:00:00Z');
    expect(said()).toHaveLength(1);
    store.setAgentAttentionAck('x', 'instructions:MEMORY.md:near\nrestart:3');
    for (const [chars, at] of [[16_800, '10:10'], [17_200, '10:20'], [16_800, '10:30'], [16_000, '10:40']] as const) {
      await pass({ 'MEMORY.md': chars }, `2026-12-20T${at}:00Z`);
      expect(said(), `${chars} at ${at}`).toHaveLength(1);
      expect(store.agentHold('x', 'instruction-alert'), `${chars} at ${at}`).toBe('MEMORY.md:near');
      expect(store.getAgent('x')!.attentionAck, `${chars} at ${at}`).toBe('instructions:MEMORY.md:near\nrestart:3');
    }
    // Past the limit: said, and worse than when it was cleared (OpenClaw cuts the file now), so the Clear goes (review of HB-1977).
    await pass({ 'MEMORY.md': 20_500 }, '2026-12-20T10:50:00Z');
    expect(store.getAgent('x')!.attentionAck).toBe('restart:3');
    // Cleared again while past it, and back to near: said, and no worse, so the Clear stands.
    store.setAgentAttentionAck('x', 'instructions:MEMORY.md:over\nrestart:3');
    await pass({ 'MEMORY.md': 19_000 }, '2026-12-20T11:00:00Z');
    expect(said().map((e) => (e.detail as { key: string }).key)).toEqual(['MEMORY.md:near', 'MEMORY.md:over', 'MEMORY.md:near']);
    expect(store.getAgent('x')!.attentionAck).toBe('instructions:MEMORY.md:over\nrestart:3');
    // Another file comes near (at 85%, as before): other files, so the Clear goes, and the new finding shows.
    await pass({ 'MEMORY.md': 19_000, 'AGENTS.md': 17_000 }, '2026-12-20T11:10:00Z');
    expect(said()).toHaveLength(4);
    expect(store.getAgent('x')!.attentionAck).toBe('restart:3');
    // AGENTS.md at 84%: still said, as it was said; under 80% it ends, MEMORY.md still near.
    await pass({ 'MEMORY.md': 19_000, 'AGENTS.md': 16_800 }, '2026-12-20T11:20:00Z');
    expect(said()).toHaveLength(4);
    await pass({ 'MEMORY.md': 19_000, 'AGENTS.md': 15_000 }, '2026-12-20T11:30:00Z');
    expect(said()).toHaveLength(5);
    expect(store.agentHold('x', 'instruction-alert')).toBe('MEMORY.md:near');
    // Under 80%, and the finding ends: nothing more said, and no hold left.
    await pass({ 'MEMORY.md': 15_999 }, '2026-12-20T11:40:00Z');
    expect(said()).toHaveLength(5);
    expect(store.agentHold('x', 'instruction-alert')).toBeUndefined();
    // 84% again, with nothing said before it: not near yet (85% raises it).
    await pass({ 'MEMORY.md': 16_800 }, '2026-12-20T11:50:00Z');
    expect(said()).toHaveLength(5);
    onlyRead();
  });

  it('one near file replaced by another in one pass is a new finding: said, and the Clear goes, though as many files are said (HB-1977 review)', async () => {
    const { store, pass, said } = await passes();
    await pass({ 'MEMORY.md': 17_200, 'AGENTS.md': 9_000 }, '2026-12-20T10:00:00Z');
    store.setAgentAttentionAck('x', 'instructions:MEMORY.md:near\nrestart:3');
    await pass({ 'MEMORY.md': 9_000, 'AGENTS.md': 17_200 }, '2026-12-20T10:10:00Z');
    // The trail, newest first.
    expect(said().map((e) => (e.detail as { key: string }).key)).toEqual(['AGENTS.md:near', 'MEMORY.md:near']);
    expect(store.agentHold('x', 'instruction-alert')).toBe('AGENTS.md:near');
    expect(store.getAgent('x')!.attentionAck).toBe('restart:3');
  });

  it('a total set in openclaw.json is held to 80% of it exactly: at 24,000 of 30,000 still said, at 23,999 not (HB-1977 review)', async () => {
    const { store, pass, said } = await passes();
    const lim = { lim: { x: { total: 30_000 } } };
    const files = (agents: number) => ({ 'AGENTS.md': agents, 'SOUL.md': 8_000, 'MEMORY.md': 8_000 });
    await pass(files(9_500), '2026-12-20T10:00:00Z', lim); // 25,500: 85% exactly
    expect(store.agentHold('x', 'instruction-alert')).toBe('total:near');
    await pass(files(8_000), '2026-12-20T10:10:00Z', lim); // 24,000: 80% exactly
    expect(store.agentHold('x', 'instruction-alert')).toBe('total:near');
    await pass(files(7_999), '2026-12-20T10:20:00Z', lim); // 23,999
    expect(store.agentHold('x', 'instruction-alert')).toBeUndefined();
    expect(said()).toHaveLength(1);
    // Not said before: 25,499 is under 85% of it.
    await pass(files(9_499), '2026-12-20T10:30:00Z', lim);
    expect(store.agentHold('x', 'instruction-alert')).toBeUndefined();
  });

  it('a file that could not be measured is not a file that shrank: the hold, the Clear and the Alert stay until a complete read (HB-1977 review)', async () => {
    const { store, pass, said, onlyRead } = await passes();
    await pass({ 'MEMORY.md': 17_200, 'SOUL.md': 900 }, '2026-12-20T10:00:00Z');
    await pass({ 'MEMORY.md': 16_800, 'SOUL.md': 900 }, '2026-12-20T10:10:00Z'); // 84%: held
    store.setAgentAttentionAck('x', 'instructions:MEMORY.md\nrestart:3');
    const held = () => {
      expect(store.agentHold('x', 'instruction-alert')).toBe('MEMORY.md:near');
      expect(store.getAgent('x')!.attentionAck).toBe('instructions:MEMORY.md\nrestart:3');
      expect(store.usage.instructionSizes(['x']).get('x')!.files.x).toEqual({ 'MEMORY.md': 16_800, 'SOUL.md': 900 });
      expect(said()).toHaveLength(1);
    };
    // MEMORY.md could not be read this time (the reader names it): what was measured last stands.
    await pass({ 'SOUL.md': 900 }, '2026-12-20T10:20:00Z', { ffail: { x: ['MEMORY.md'] } });
    held();
    // A reading with no entry for the agent's directory at all: the same.
    await pass({}, '2026-12-20T10:30:00Z', { files: { 'other-agent': { 'AGENTS.md': 100 } } });
    held();
    // The rest of the reading is still this pass's.
    expect(store.tokenHealths(['x']).get('x')!.at).toBe('2026-12-20T10:30:00.000Z');
    // A complete read under 80%: it ends, and its Clear with it.
    await pass({ 'MEMORY.md': 15_999, 'SOUL.md': 900 }, '2026-12-20T10:40:00Z');
    expect(store.agentHold('x', 'instruction-alert')).toBeUndefined();
    expect(store.getAgent('x')!.attentionAck).toBe('restart:3');
    // With nothing measured before, a failed read says nothing of the files: no Alert from half of them.
    const fresh = await passes();
    await fresh.pass({ 'AGENTS.md': 19_000 }, '2026-12-20T10:00:00Z', { ffail: { x: ['MEMORY.md'] } });
    expect(fresh.store.agentHold('x', 'instruction-alert')).toBeUndefined();
    expect(fresh.store.usage.instructionSizes(['x']).get('x')?.files.x).toBeUndefined();
    onlyRead();
  });

  it('a store reopened with a Clear made before (it says "over"): MEMORY.md trimmed to near stays cleared on the page, before the next pass and after; the trail says how far each time (HB-1977 review)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-clear-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'hatchabot.db');
    const page = pageClear();
    // The release before: MEMORY.md past its limit, said, and cleared from Alerts by the page then (its key said how far).
    const db = new Database(file);
    const before = await passes(db);
    await before.pass({ 'MEMORY.md': 20_500 }, '2026-12-20T10:00:00Z');
    before.store.setAgentAttentionAck('x', 'instructions:MEMORY.md:over');
    db.close();
    // This release opens the same file.
    const store = new Store(new Database(file));
    onTestFinished(() => { store.rawDb().close(); });
    const { f, register } = testWorld({ store, provider: before.provider });
    await register();
    const x = async () => ((await f.inject({ method: 'GET', url: '/v1/agents', headers: { 'x-hatchabot-owner': 'user-o' } })).json() as Array<Record<string, any>>).find((a) => a.id === 'x')!;
    // The trail, oldest first.
    const said = () => store.listEvents(['x'], 50).filter((e) => e.event === 'instructions.near_limit').map((e) => (e.detail as { key: string }).key).reverse();
    let seen = await x();
    expect(seen.instructionSize).toMatchObject({ key: 'MEMORY.md:over' });
    expect(seen.attentionAck).toBe('instructions:MEMORY.md:over');
    expect(page.cleared(seen)).toBe(true);
    expect(said()).toEqual(['MEMORY.md:over']);
    // Trimmed to 95%: near now, the same file. The trail says so; the Clear stands, as the page reads it.
    await before.pass({ 'MEMORY.md': 19_000 }, '2026-12-20T10:10:00Z', {}, { store, providerFor: () => before.provider });
    seen = await x();
    expect(seen.instructionSize).toMatchObject({ key: 'MEMORY.md:near' });
    expect(seen.attentionAck).toBe('instructions:MEMORY.md:over');
    expect(said()).toEqual(['MEMORY.md:over', 'MEMORY.md:near']);
    expect(page.cleared(seen)).toBe(true);
    // A Clear the page makes now says how far the file is.
    expect(page.fingerprint(seen)).toBe('instructions:MEMORY.md:near');
  });

  describe("the owner's Clear holds while each file it names, and the total, is no worse than when it was cleared; the page reads it the same (HB-1977 review)", () => {
    /** The pass world, the stored Clear, and the page's reading of the agent after a pass: its finding as the list says it (the hold) and its Clear's line for it (the page's stub flags nothing else). */
    async function cleared() {
      const w = await passes();
      const page = pageClear();
      const ack = () => w.store.getAgent('x')!.attentionAck;
      const pageSees = () => page.cleared({ id: 'x', state: 'RUNNING', instructionSize: { key: w.store.agentHold('x', 'instruction-alert')!, line: 'near' },
        attentionAck: ack()?.split('\n').filter((k) => k.startsWith('instructions:')).join('\n') });
      return { ...w, ack, pageSees };
    }

    it('1. cleared while past the limit, trimmed to near: kept', async () => {
      const { store, pass, ack, pageSees } = await cleared();
      await pass({ 'MEMORY.md': 20_500 }, '2026-12-20T10:00:00Z');
      store.setAgentAttentionAck('x', 'instructions:MEMORY.md:over\nrestart:3');
      await pass({ 'MEMORY.md': 19_000 }, '2026-12-20T10:10:00Z');
      expect(ack()).toBe('instructions:MEMORY.md:over\nrestart:3');
      expect(pageSees()).toBe(true);
    });

    it('2. cleared while near, now past it: gone, the rest of the Clear standing; and a Clear made from a page that had not seen that pass, at the next', async () => {
      const { store, pass, ack, pageSees } = await cleared();
      await pass({ 'MEMORY.md': 19_000 }, '2026-12-20T10:00:00Z');
      store.setAgentAttentionAck('x', 'instructions:MEMORY.md:near\nrestart:3');
      expect(pageSees()).toBe(true);
      await pass({ 'MEMORY.md': 20_500 }, '2026-12-20T10:10:00Z');
      expect(ack()).toBe('restart:3');
      // Near, stored while the finding is past it: the page shows it, and the next pass drops it, the finding unchanged.
      store.setAgentAttentionAck('x', 'instructions:MEMORY.md:near\nrestart:3');
      expect(pageSees()).toBe(false);
      await pass({ 'MEMORY.md': 20_600 }, '2026-12-20T10:20:00Z');
      expect(ack()).toBe('restart:3');
    });

    it('3. another file in its place: gone', async () => {
      const { store, pass, ack, pageSees } = await cleared();
      await pass({ 'MEMORY.md': 19_000 }, '2026-12-20T10:00:00Z');
      store.setAgentAttentionAck('x', 'instructions:MEMORY.md:near\nrestart:3');
      await pass({ 'MEMORY.md': 9_000, 'AGENTS.md': 19_000 }, '2026-12-20T10:10:00Z');
      expect(ack()).toBe('restart:3');
      expect(pageSees()).toBe(false);
    });

    it('4. a stored Clear that says neither near nor over holds as near: kept while near, gone past the limit', async () => {
      const { store, pass, ack, pageSees } = await cleared();
      await pass({ 'MEMORY.md': 19_000 }, '2026-12-20T10:00:00Z');
      store.setAgentAttentionAck('x', 'instructions:MEMORY.md\nrestart:3');
      await pass({ 'MEMORY.md': 19_100 }, '2026-12-20T10:10:00Z');
      expect(ack()).toBe('instructions:MEMORY.md\nrestart:3');
      expect(pageSees()).toBe(true);
      await pass({ 'MEMORY.md': 20_500 }, '2026-12-20T10:20:00Z');
      expect(ack()).toBe('restart:3');
    });

    it('the total, near when cleared, now past the 30,000 set in openclaw.json with no file past its own: gone', async () => {
      const { store, pass, ack, pageSees } = await cleared();
      const lim = { lim: { x: { total: 30_000 } } };
      await pass({ 'AGENTS.md': 9_000, 'SOUL.md': 9_000, 'MEMORY.md': 8_000 }, '2026-12-20T10:00:00Z', lim);
      expect(store.agentHold('x', 'instruction-alert')).toBe('total:near');
      store.setAgentAttentionAck('x', 'instructions:total:near\nrestart:3');
      await pass({ 'AGENTS.md': 10_500, 'SOUL.md': 10_500, 'MEMORY.md': 10_500 }, '2026-12-20T10:10:00Z', lim);
      expect(store.agentHold('x', 'instruction-alert')).toBe('total:over');
      expect(ack()).toBe('restart:3');
      expect(pageSees()).toBe(false);
    });
  });

  it('the whole of them is held the same way: said from 85% of the total, until under 80% of it (HB-1977)', async () => {
    const { store, pass, said } = await passes();
    const files = (each: number) => ({ 'AGENTS.md': each, 'SOUL.md': each, 'IDENTITY.md': each, 'USER.md': 1_000 });
    await pass(files(16_700), '2026-12-20T10:00:00Z'); // 51,100 of 60,000: 85.2%
    expect(store.agentHold('x', 'instruction-alert')).toBe('total:near');
    await pass(files(16_000), '2026-12-20T10:10:00Z'); // 49,000: 81.7%
    expect(store.agentHold('x', 'instruction-alert')).toBe('total:near');
    expect(said()).toHaveLength(1);
    await pass(files(15_600), '2026-12-20T10:20:00Z'); // 47,800: 79.7%
    expect(store.agentHold('x', 'instruction-alert')).toBeUndefined();
    expect(said()).toHaveLength(1);
  });
});

/**
 * The page's Clear from Alerts (web/app/operations.js) as it ships: its
 * fingerprint and its test, over an agent's instruction-size Alert keyed as
 * the page's agentAttention keys it.
 */
function pageClear() {
  const ops = readFileSync(new URL('../web/app/operations.js', import.meta.url), 'utf8');
  const from = ops.indexOf('function attentionFingerprint(a)'), to = ops.indexOf('// ---- Check all');
  if (from < 0 || to < from) throw new Error('no Clear in web/app/operations.js');
  const c = vm.createContext({
    agentAttention: (a: { instructionSize?: { key: string; line?: string } }) => (a.instructionSize?.line ? [{ key: 'instructions:' + a.instructionSize.key }] : []),
    v2HealthBad: () => false,
  });
  vm.runInContext(ops.slice(from, to), c);
  return { fingerprint: (a: object) => c.attentionFingerprint(a) as string, cleared: (a: object) => c.attentionCleared(a) as boolean };
}

describe('a Clear of an instruction-size finding holds while each file it names is no worse; the page and the server alike (HB-1977 review)', () => {
  const agent = (key: string, attentionAck?: string) => ({ id: 'x', state: 'RUNNING', instructionSize: { key, line: 'its file is near' }, attentionAck });
  // [the key the Clear was made on, the finding now, whether the Clear holds]
  const CASES: Array<[string, string, boolean]> = [
    ['MEMORY.md:over', 'MEMORY.md:near', true], // 1. cleared while over, trimmed to near
    ['MEMORY.md:over', 'MEMORY.md:over', true],
    ['MEMORY.md:near', 'MEMORY.md:over', false], // 2. cleared while near, now past the limit
    ['MEMORY.md:near,total:near', 'MEMORY.md:near,total:over', false], // the total past its limit
    ['MEMORY.md:near,total:over', 'MEMORY.md:near,total:near', true],
    ['MEMORY.md:near', 'AGENTS.md:near', false], // 3. another file in its place
    ['MEMORY.md:over,total:near', 'AGENTS.md:near,total:near', false],
    ['MEMORY.md:near', 'AGENTS.md:near,MEMORY.md:near', false], // another file beside it
    ['AGENTS.md:near,MEMORY.md:near', 'MEMORY.md:near', false], // one fewer: the server drops it when the finding changes
    ['MEMORY.md', 'MEMORY.md:near', true], // 4. a Clear that does not say how far holds as near
    ['MEMORY.md', 'MEMORY.md:over', false],
    ['MEMORY.md,total', 'MEMORY.md:near,total:over', false],
  ];
  it.each(CASES)('cleared on %s, now %s: holds %s', (cleared, now, holds) => {
    expect(instructionClearHolds(cleared, now)).toBe(holds);
    expect(pageClear().cleared(agent(now, `instructions:${cleared}`))).toBe(holds);
  });
  it('the page\'s Clear keeps how far each file is, and the rest of the Clear is compared as it was', () => {
    const page = pageClear();
    expect(page.fingerprint(agent('MEMORY.md:over,total:near'))).toBe('instructions:MEMORY.md:over,total:near');
    expect(page.cleared(agent('MEMORY.md:near'))).toBe(false);
    const other = { ...agent('MEMORY.md:near', 'instructions:MEMORY.md:over\nopsDrift'), opsDrift: true };
    expect(page.cleared(other)).toBe(true);
    expect(page.cleared({ ...other, attentionAck: 'instructions:MEMORY.md:over' })).toBe(false);
    expect(page.cleared({ ...other, opsDrift: false })).toBe(false);
    expect(page.cleared({ ...other, instructionSize: undefined })).toBe(false);
    expect(instructionClearOf('opsDrift\ninstructions:MEMORY.md:near,total:near\nrestart:3')).toBe('MEMORY.md:near,total:near');
    expect(instructionClearOf('opsDrift')).toBeUndefined();
    expect(instructionClearOf(undefined)).toBeUndefined();
  });
});

describe("the reader, in its sandbox, against an agent's files", () => {
  /** Each file under the agent's folder: its bytes and its time, to see none is touched. */
  const snapshot = (dir: string) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => { const p = join(e.parentPath, e.name); return [p, { bytes: readFileSync(p).toString('base64'), mtime: statSync(p).mtimeMs }]; }));

  it("counts as OpenClaw does, says the limits set and whose setup is pending, and leaves every file of the agent's as it was", () => {
    const { home, root, read } = usageReaderFixture();
    const kitchen = join(root, 'kitchen', 'agent'), garden = join(root, 'garden', 'agent'), shed = join(root, 'shed', 'agent');
    for (const d of [kitchen, garden, shed]) mkdirSync(d, { recursive: true });
    // Trailing blanks are not counted: a 20,000-character file and its last newline is whole.
    writeFileSync(join(kitchen, 'AGENTS.md'), 'a'.repeat(20_000) + '\n\n  \n');
    writeFileSync(join(kitchen, 'HEARTBEAT.md'), 'h'.repeat(300));
    writeFileSync(join(kitchen, 'MEMORY.md'), 'm'.repeat(1_048_577));
    writeFileSync(join(kitchen, 'BOOTSTRAP.md'), 'b'.repeat(100));
    // Setup done in the workspace's own state file (2026.6.11), or in the state database (2026.9).
    writeFileSync(join(garden, 'BOOTSTRAP.md'), 'b'.repeat(100));
    writeFileSync(join(garden, 'openclaw-workspace-state.json'), JSON.stringify({ setupCompletedAt: '2026-12-01T00:00:00.000Z' }));
    writeFileSync(join(shed, 'BOOTSTRAP.md'), 'b'.repeat(100));
    mkdirSync(join(root, '..', 'state'), { recursive: true });
    const st = new Database(join(root, '..', 'state', 'openclaw.sqlite'));
    st.exec('CREATE TABLE workspace_setup_state (workspace_key TEXT PRIMARY KEY, workspace_path TEXT, version INTEGER, bootstrap_seeded_at TEXT, setup_completed_at TEXT, updated_at INTEGER)');
    st.prepare('INSERT INTO workspace_setup_state VALUES (?, ?, 1, NULL, ?, 0)').run('k-shed', shed, '2026-12-02T00:00:00.000Z');
    st.prepare('INSERT INTO workspace_setup_state VALUES (?, ?, 1, NULL, NULL, 0)').run('k-kitchen', kitchen);
    st.close();
    writeFileSync(join(root, '..', 'openclaw.json'), JSON.stringify({ agents: { defaults: { bootstrapMaxChars: 15_000 }, list: [{ id: 'kitchen', bootstrapTotalMaxChars: 40_000 }, { id: 'garden', bootstrapMaxChars: 'many' }] } }));
    // A count kept by the reader before this release, which did not trim: not used again.
    mkdirSync(join(home, 'tmp'), { recursive: true });
    const old = join(home, 'tmp', 'hatchabot-instruction-sizes.json');
    writeFileSync(old, JSON.stringify({ [join(kitchen, 'AGENTS.md')]: [statSync(join(kitchen, 'AGENTS.md')).size, statSync(join(kitchen, 'AGENTS.md')).mtimeMs, 20_005] }));
    const before = snapshot(root);
    const { out, code, stderr } = read();
    expect(code, stderr).toBe(0);
    const h = out.health as TokenHealthRaw;
    expect(h.fv).toBe(2);
    expect(h.files.kitchen).toEqual({ 'AGENTS.md': 20_000, 'HEARTBEAT.md': 300, 'MEMORY.md': 1_048_577, 'BOOTSTRAP.md': 100 });
    expect(h.fover).toEqual({ kitchen: ['MEMORY.md'] });
    expect(h.pending).toEqual(['kitchen']);
    expect(h.lim).toEqual({ kitchen: { max: 15_000, total: 40_000 }, shed: { max: 15_000 } });
    // Read again with nothing changed: the same, from the kept counts.
    expect(read().out.health.files.kitchen).toEqual(h.files.kitchen);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(home, 'tmp', 'hatchabot-instruction-sizes-v2.json'))).toBe(true);
    // Not one byte, and no time, of the agent's files changed, and nothing was added among them.
    expect(snapshot(root)).toEqual(before);
    // What the alert makes of it: the configured 15,000 for each file, MEMORY.md over 1 MB, HEARTBEAT.md not on this OpenClaw.
    expect(instructionAlertOf({ ...h, ocv: PINNED }, 'kitchen')).toMatchObject({ key: 'AGENTS.md:over,MEMORY.md:over' });
  });

  it('a file it could not measure (a loop of links here) is named in ffail, not left out as if it were not there; a file not there is not named (HB-1977 review)', () => {
    const { root, read } = usageReaderFixture();
    const kitchen = join(root, 'kitchen', 'agent'), garden = join(root, 'garden', 'agent');
    for (const d of [kitchen, garden]) mkdirSync(d, { recursive: true });
    writeFileSync(join(kitchen, 'MEMORY.md'), 'm'.repeat(500));
    symlinkSync('AGENTS.md', join(kitchen, 'AGENTS.md'));
    writeFileSync(join(garden, 'AGENTS.md'), 'a'.repeat(100));
    const { out, code, stderr } = read();
    expect(code, stderr).toBe(0);
    const h = out.health as TokenHealthRaw;
    expect(h.files).toEqual({ kitchen: { 'MEMORY.md': 500 }, garden: { 'AGENTS.md': 100 } });
    expect(h.ffail).toEqual({ kitchen: ['AGENTS.md'] });
  });
});
