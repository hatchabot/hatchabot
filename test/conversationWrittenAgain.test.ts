import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readerHome, readerOptions } from './helpers/scriptEnv.js';
import { database, entry, MODEL, reading, reply, text, usage, usagePass, type Entry, type Row } from './helpers/transcriptRows.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';
import { HISTORY_SCRIPT, webChatStoreKey } from '../src/orchestrator/conversation/webChat.js';
import { RENDER_SCRIPT } from '../src/orchestrator/memory/transcript.js';

/**
 * A conversation OpenClaw wrote again (HB-2170, HB-2171). OpenClaw 2026.9 sends
 * an agent's earlier thinking back with each message. When the source refuses
 * it (its instructions or memory changed since), OpenClaw asks once more
 * without it, and appends every entry from the first reply with thinking on
 * once more, without the thinking: a new id, the time of the repair, and the
 * message otherwise as it was, `usage` included, but that what it masks (a
 * link's token) is masked once more. The rows it had stay. No call was made for
 * a copy, and nobody said it twice. Made-up conversations.
 */
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

/** A long secret as OpenClaw masks it, and that mask as it masks it once more. */
const MASKED = 'sunflo…2291';
/** The rows after OpenClaw's repair at `at`: those it had, then the copies, from the first reply with thinking on. */
function writtenAgain(rows: Entry[], at: number): Entry[] {
  const thinks = (e: Entry) => !!e.message?.content?.some((c) => c.type === 'thinking');
  return [...rows, ...rows.slice(rows.findIndex(thinks)).map((e) => {
    const copy: Entry = JSON.parse(JSON.stringify({ ...e, id: randomUUID(), timestamp: new Date(at).toISOString() }).replaceAll(MASKED, '***'));
    if (!copy.message || !thinks(e)) return copy;
    const content = copy.message.content.filter((c) => c.type !== 'thinking');
    return { ...copy, message: { ...copy.message, content: content.length ? content : [text('[assistant reasoning omitted]')] } };
  })];
}

afterEach(() => { vi.useRealTimers(); });

describe('what an agent used, once OpenClaw wrote its conversation again', () => {
  const now = Date.parse('2026-11-18T15:20:00Z');
  /** `perDay` questions answered on each of the `days` days before `now`. */
  const talk = (days: number, perDay: number) => {
    const out: Entry[] = [];
    for (let d = days; d >= 1; d--) for (let i = 0; i < perDay; i++) {
      const at = now - d * DAY + i * MIN;
      out.push(entry(at, { role: 'user', content: [text(`Question ${d}.${i}`)] }), reply(at + 5000, `Answer ${d}.${i}`));
    }
    return out;
  };

  it('is what it used before: calls, tokens and days, turns, tools, failures, web searches, compactions, context', () => {
    const at = now - 3 * HOUR;
    const rows = [
      ...talk(3, 10),
      entry(at, { role: 'user', content: [text('Which film is on tonight?')] }),
      reply(at + 1000, '', { stopReason: 'toolUse', content: [{ type: 'thinking', thinking: '' }, { type: 'toolCall', id: 'call_1', name: 'web_search' }, { type: 'toolCall', id: 'call_2', name: 'read' }] }),
      entry(at + 2000, { role: 'toolResult', toolCallId: 'call_1', toolName: 'web_search', content: [text('{"provider":"brave"}')], details: { provider: 'brave' } }),
      entry(at + 3000, { role: 'toolResult', toolCallId: 'call_2', toolName: 'read', isError: true, content: [text('no such file')] }),
      reply(at + 4000, `The one about bees: https://films.example/bees?token=${MASKED}`),
      { type: 'compaction', id: randomUUID(), timestamp: new Date(at + 5000).toISOString(), summary: `Films (token=${MASKED}) and bins.`, tokensBefore: 150_000 },
      entry(at + 6000, { role: 'user', content: [text(`And tomorrow? https://films.example/?token=${MASKED}`)] }),
      reply(at + 7000, '', { stopReason: 'error', responseId: undefined, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, errorMessage: '429 rate_limit_error', content: [] }),
      { type: 'custom', customType: 'openclaw:prompt-error', id: randomUUID(), timestamp: new Date(at + 7000).toISOString(), data: { timestamp: at + 7000, runId: 'run-1', error: '429' } },
      reply(at + 9000, '', { content: [{ type: 'thinking', thinking: '' }] }), // all thinking: its copy says "reasoning omitted"
    ];
    const before = reading(rows, now), after = reading(writtenAgain(rows, now - 5 * MIN), now);
    expect(before.models[MODEL].calls).toBe(33);
    expect(before.window.promptErrors).toBe(1);
    expect(after).toEqual(before);
    // A second repair, and a conversation begun from the copies (their ids, another session, read first).
    const twice = writtenAgain(writtenAgain(rows, now - 5 * MIN), now - 2 * MIN);
    expect(reading(twice, now).models).toEqual(before.models);
    const copies = writtenAgain(rows, now - 5 * MIN).slice(rows.length);
    expect(reading([...writtenAgain(rows, now - 5 * MIN).slice(0, rows.length), ...copies, ...copies.map((e) => ({ ...e, s: 's0' }))], now).models[MODEL].calls).toBe(33);
  });

  it('two calls are never one: any field that differs keeps them apart, and one that does not say when it was is known by its id alone', () => {
    const at = now - HOUR, noId = { responseId: undefined };
    const calls = (...rows: Row[]) => reading(rows, now).models[MODEL]?.calls ?? 0;
    const same = () => reply(at, 'Yes.', { responseId: 'chatcmpl-7' });
    expect(calls(same(), same())).toBe(1); // a copy
    // A local model server gives its few response ids out again.
    expect(calls(same(), { ...same(), message: { ...same().message!, timestamp: at + 1 } })).toBe(2);
    expect(calls(same(), reply(at, 'Yes.', { responseId: 'chatcmpl-7', usage: usage(501) }))).toBe(2);
    expect(calls(same(), reply(at, 'Yes.', { responseId: 'chatcmpl-8' }))).toBe(2);
    // No response id: its time, its counts and how it ended.
    expect(calls(reply(at, 'Yes.', noId), reply(at, 'Yes.', noId))).toBe(1);
    expect(calls(reply(at, 'Yes.', noId), reply(at + 1, 'Yes.', noId))).toBe(2);
    expect(calls(reply(at, 'Yes.', noId), reply(at, 'Yes.', { ...noId, stopReason: 'length' }))).toBe(2);
    // An older transcript, its messages without a time: each entry a call, the same entry twice one.
    const old = () => reply(at, 'Yes.', { timestamp: undefined }), one = old();
    expect(calls(old(), old())).toBe(2);
    expect(calls(one, { ...one })).toBe(1);
    // Two conversations refused in the same millisecond, nothing else to tell them by: two failures; in one, one.
    const refused = (s: string) => ({ ...reply(at, '', { ...noId, stopReason: 'error', errorMessage: '529 overloaded', usage: {}, content: [] }), s });
    const failed = (...rows: Row[]) => reading(rows, now).window.models[MODEL].failedTurns;
    expect(failed(refused('s1'), refused('s2'))).toBe(2);
    expect(failed(refused('s1'), refused('s1'))).toBe(1);
  });

  it('is what its budget goes by: it is not stopped', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now });
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1', name: 'Trip Planner', slug: 'trip-planner', accountId: 'tripbot' });
    const set = await w.f.inject({ method: 'PUT', url: '/v1/agents/a1/budget', headers: { ...as(), 'content-type': 'application/json' }, payload: JSON.stringify({ usd: 12, atLimit: 'pause' }) });
    expect(set.statusCode, set.body).toBe(200);
    const pass = async (rows: Entry[]) => {
      await usagePass(w, { a1: reading(rows, Date.now()) });
      const a = (await w.f.inject({ method: 'GET', url: '/v1/budgets', headers: as() })).json().agents.find((x: { id: string }) => x.id === 'a1');
      return { spent: a.spent, state: w.store.getAgent('a1')!.state };
    };
    const rows = talk(5, 40);
    expect(await pass(rows)).toEqual({ spent: 8, state: 'RUNNING' });
    let seen;
    for (let i = 1; i <= 4; i++) { vi.setSystemTime(now + i * 10 * MIN); seen = await pass(writtenAgain(rows, now + MIN)); }
    expect(seen).toEqual({ spent: 8, state: 'RUNNING' });
  }, 60_000);
});

it('the first right total after a doubled one is no use, no negative day, no message and no new month; the next real use counts', async () => {
  const start = Date.parse('2026-11-18T10:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'], now: start });
  const w = await makeWorld();
  await seedRunningAgent(w, { id: 'a1', name: 'Trip Planner', slug: 'trip-planner', accountId: 'tripbot' });
  await w.f.inject({ method: 'PUT', url: '/v1/agents/a1/spend-alert', headers: { ...as(), 'content-type': 'application/json' }, payload: JSON.stringify({ every: 5 }) });
  const rows: Entry[] = [];
  const answers = (from: number, n: number) => { for (let i = 0; i < n; i++) rows.push(reply(from + i * 1000, `Answer ${rows.length}`)); };
  answers(start - 2 * DAY, 200); // $8, the day before yesterday
  const before = rows.length;
  answers(start - HOUR + MIN, 1); // today's one call, the one OpenClaw wrote the conversation again for
  /** As a release before this one read them: the copies' own times left out, each is known by its id alone. */
  const doubled = () => [...writtenAgain(rows.slice(0, before), start - HOUR).map((e, i) => (i < before ? e : { ...e, message: { ...e.message!, timestamp: undefined } })), ...rows.slice(before)];
  const told = vi.spyOn(w.store.budgets, 'setSpendAlertState');
  const pass = async (read: Entry[], at: number) => {
    vi.setSystemTime(at);
    await usagePass(w, { a1: reading(read, at) });
    const json = async (url: string) => (await w.f.inject({ method: 'GET', url, headers: as() })).json();
    return {
      spent: (await json('/v1/budgets')).agents.find((x: { id: string }) => x.id === 'a1')?.spent ?? w.store.costBetween('2026-11-01', '2026-11-31', ['a1']).get('a1'),
      used: w.store.tokenDeltas(new Set(['a1']), new Date(start - 8 * DAY).toISOString()).reduce((n, d) => n + d.delta, 0),
      days: (await json('/v1/usage/history')).points.map((p: { delta?: number }) => p.delta ?? 0),
    };
  };
  const wrong = await pass(doubled(), start);
  expect(wrong).toMatchObject({ spent: expect.closeTo(16.04, 6), used: 401 * 102_500 });
  const right = await pass(rows, start + 10 * MIN);
  expect(right.spent).toBeCloseTo(8.04, 6);
  expect(right.used, 'a fall is no use').toBe(wrong.used);
  expect(Math.min(...right.days)).toBeGreaterThanOrEqual(0);
  // Told nothing for the fall, nor again for the steps passed before it; what it uses from here on counts.
  told.mockClear();
  answers(start + 11 * MIN, 60); // $2.40 more
  const later = await pass(rows, start + 20 * MIN);
  expect(later.spent).toBeCloseTo(10.44, 6);
  expect(later.used).toBe(wrong.used + 60 * 102_500);
  expect(told).not.toHaveBeenCalled();
}, 60_000);

it('agents a doubled figure had stopped run again once it is read right: a higher limit until then, on its own budget or the whole machine\'s', async () => {
  const start = Date.parse('2026-11-18T10:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'], now: start });
  const w = await makeWorld();
  await seedRunningAgent(w, { id: 'a1', name: 'Trip Planner', slug: 'trip-planner', accountId: 'tripbot' });
  await seedRunningAgent(w, { id: 'a2', name: 'Garden Notes', slug: 'garden-notes', accountId: 'gardenbot' });
  const rows = [...Array.from({ length: 200 }, (_, i) => reply(start - 2 * HOUR + i * 1000, `Answer ${i}`))]; // $8
  const double = [...rows, ...rows.map((e) => ({ ...e, id: randomUUID(), message: { ...e.message!, timestamp: undefined } }))];
  let minutes = 0;
  const pass = async (read: Entry[]) => {
    vi.setSystemTime(start + (minutes += 10) * MIN);
    await usagePass(w, { a1: reading(read, Date.now()) });
  };
  const states = () => ['a1', 'a2'].map((id) => w.store.getAgent(id)!.state);
  const limit = async (url: string, usd: number | null) => {
    const r = await w.f.inject({ method: 'PUT', url, headers: { ...as(), 'content-type': 'application/json' }, payload: JSON.stringify({ usd, atLimit: 'pause' }) });
    expect(r.statusCode, r.body).toBe(200);
  };
  for (const [url, other] of [['/v1/agents/a1/budget', 'RUNNING'], ['/v1/budgets/machine', 'STOPPED']] as const) {
    await limit(url, 12);
    for (let i = 0; i < 4; i++) await pass(double);
    expect(states()).toEqual(['STOPPED', other]);
    await limit(url, 30);
    await pass(rows);
    await pass(rows);
    await limit(url, 12);
    await pass(rows);
    expect(states()).toEqual(['RUNNING', 'RUNNING']);
    await limit(url, null);
  }
}, 60_000);

describe('a conversation OpenClaw wrote again, as people read it', () => {
  const AT = Date.parse('2026-11-18T15:20:00Z');
  const said = [['user', 'When do the bins go out?'], ['assistant', 'On Tuesday evening.'], ['user', `And the garden waste? https://bins.example/?token=${MASKED}`], ['assistant', `Every second Friday: https://bins.example/garden?token=${MASKED}`]] as const;
  /** Sam's chat (`before`: older messages of it), and with `again` its copies: what the app shows, and what Recover context saves. */
  function read(again: boolean, before: Entry[] = []) {
    const root = readerHome('hb-again-');
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'kitchen', 'agent'), { recursive: true });
    const key = webChatStoreKey('kitchen', 'user-sam');
    const rows = [...before, ...said.map(([role, words], i) => role === 'user'
      ? entry(AT - (60 - i * 5) * MIN, { role, content: [text(`[Sam via the web app]\n${words}`)] }) : reply(AT - (60 - i * 5) * MIN, words))];
    database(join(root, 'kitchen', 'agent', 'openclaw-agent.sqlite'), again ? writtenAgain(rows, AT) : rows, key);
    const run = (script: string, env: Record<string, string>) => JSON.parse(execFileSync(process.execPath, ['--no-warnings', '-e', script], { ...readerOptions(root, { AGENTS_DIR: root, SLUG: 'kitchen', ...env }), encoding: 'utf8', maxBuffer: 1 << 26 }));
    return {
      chat: run(HISTORY_SCRIPT, { SKEY: key, CAP: '100', PENDING: '' }).messages as Array<{ role: string; text: string; at: string }>,
      recovered: run(RENDER_SCRIPT, { NAME_B64: Buffer.from('Kitchen').toString('base64'), TZ: 'UTC' }),
    };
  }

  it('shows each message once, when it was said', () => {
    const { chat } = read(true);
    expect(chat.map((m) => m.text.split('\n').at(-1))).toEqual(said.map(([, words]) => words));
    expect(chat).toEqual(read(false).chat.map((m, i) => ({ ...m, at: chat[i]!.at })));
    expect(chat.map((m) => Date.parse(m.at))).toEqual(said.map((_, i) => AT - (60 - i * 5) * MIN));
  });
  it('shows the newest hundred of a long one, none of them twice', () => {
    const long = Array.from({ length: 300 }, (_, i) => i % 2 ? reply(AT - DAY + i * MIN, `Answer ${i}`) : entry(AT - DAY + i * MIN, { role: 'user', content: [text(`[Sam via the web app]\nQuestion ${i}`)] }));
    const { chat } = read(true, long), once = read(false, long).chat;
    expect(chat).toHaveLength(100);
    expect(chat.map((m) => [m.text, m.at])).toEqual(once.map((m) => [m.text, m.at]));
  });
  it('holds each message once in what Recover context saves', () => {
    const { recovered } = read(true);
    expect(recovered).toEqual(read(false).recovered);
    for (const once of ['On Tuesday evening.', 'And the garden waste?', 'Every second Friday']) expect(JSON.stringify(recovered).split(once), once).toHaveLength(2);
  });
});

it('every file that reads the transcripts knows a message by the one rule', () => {
  // The last line of a conversation is the same words in a copy; the archive's look shows the rows as they are.
  const asItIs = ['src/orchestrator/conversation/recent.ts', 'src/orchestrator/diagnostics/inspect.ts'];
  const readers = (readdirSync('src', { recursive: true }) as string[]).map((f) => join('src', f)).filter((f) => f.endsWith('.ts') && readFileSync(f, 'utf8').includes('transcript_events'));
  expect(readers.length).toBeGreaterThan(asItIs.length);
  for (const f of readers) if (!asItIs.includes(f)) expect(readFileSync(f, 'utf8'), f).toContain('${MESSAGE_KEY_SCRIPT}');
});
