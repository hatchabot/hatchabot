import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Agent } from '../src/domain/types.js';
import { REST_BY_NAME } from '../src/mgmt/restTools.js';
import { guestConsoleSessionKey } from '../src/openclaw/consoleIdentity.js';
import { markBusy } from '../src/orchestrator/coordination/busy.js';
import { webChatStoreKey } from '../src/orchestrator/conversation/webChat.js';
import { createConversationSearch, fold, marksOf, parseSearch, searchShell, searchTerms, shownLine, SEARCH_MS, SEARCH_TERMS_MAX, type SearchAnswer, type SearchRead, type SearchTerm } from '../src/orchestrator/conversation/search.js';
import { onShell } from './helpers/modelCommands.js';
import { testWorld } from './helpers/testWorld.js';

/** "Which agent was I talking to about …?" (src/orchestrator/conversation/search.ts). */

const terms = (...q: string[]): SearchTerm[] => {
  const t = searchTerms(q);
  if ('error' in t) throw new Error(t.error);
  return t;
};
const T0 = Date.parse('2026-12-01T10:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
let n = 0;
const ev = (role: string, text: unknown, min = 0, more: object = {}) =>
  JSON.stringify({ type: 'message', id: `e${++n}`, timestamp: at(min), message: { role, content: typeof text === 'string' ? [{ type: 'text', text }] : text, timestamp: T0 + min * 60_000, ...more } });
const fromTelegram = (id: string, name: string, text: string) =>
  `Conversation info ⟦openclaw:ctx⟧\n\`\`\`json\n${JSON.stringify({ sender: { id, name } })}\n\`\`\`\n\n${text}`;

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), 'hb-search-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function run(root: string, q: string[], keys: string[] | null = null, ms?: number): SearchRead {
  const out = execFileSync('bash', ['-c', searchShell('kitchen', terms(...q), keys, ms)], { env: { ...process.env, AGENTS_DIR: root }, encoding: 'utf8' });
  return parseSearch(out, q.length)!;
}
const texts = (r: SearchRead) => r.lines.map((l) => l.text);
/** A 2026.9 agent: conversations by key, each a list of windows of events, the last one current; and archived ones. */
function database(root: string, chats: Record<string, string[][]>, archived: Array<{ key: string; id: string; events: string[]; zstd?: boolean }> = []): Database.Database {
  mkdirSync(join(root, 'kitchen', 'agent'), { recursive: true });
  const db = new Database(join(root, 'kitchen', 'agent', 'openclaw-agent.sqlite'));
  db.exec(`CREATE TABLE session_nodes (session_key TEXT PRIMARY KEY, current_session_id TEXT NOT NULL);
    CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, session_key TEXT NOT NULL, updated_at INTEGER);
    CREATE TABLE transcript_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT, event_zstd BLOB, PRIMARY KEY (session_id, seq));
    CREATE TABLE session_transcript_archives (session_id TEXT, session_key TEXT, encoding TEXT, archive_blob BLOB);`);
  let id = 0;
  for (const [key, windows] of Object.entries(chats)) windows.forEach((events, w) => {
    const sid = `w${++id}`;
    db.prepare('INSERT INTO session_windows VALUES (?, ?, 0)').run(sid, key);
    if (w === windows.length - 1) db.prepare('INSERT INTO session_nodes VALUES (?, ?)').run(key, sid);
    // Every other one compressed, as OpenClaw does with the long ones.
    events.forEach((e, seq) => db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?)').run(sid, seq, seq % 2 ? null : e, seq % 2 ? zstdCompressSync(Buffer.from(e)) : null));
  });
  for (const a of archived) db.prepare('INSERT INTO session_transcript_archives VALUES (?, ?, ?, ?)')
    .run(a.id, a.key, a.zstd ? 'zstd' : 'identity', a.zstd ? zstdCompressSync(Buffer.from(a.events.join('\n'))) : Buffer.from(a.events.join('\n')));
  return db;
}

describe('what is looked for (searchTerms)', () => {
  it('words, a quoted phrase, and other ways to say it', () => {
    expect(terms('Real  Estate')).toEqual([{ text: 'Real Estate', words: ['real', 'estate'] }]);
    expect(terms('"real estate" café', 'Mortgage')).toEqual([{ text: '"real estate" café', words: ['real estate', 'cafe'] }, { text: 'Mortgage', words: ['mortgage'] }]);
    expect(terms('“open house”')[0]!.words).toEqual(['open house']);
    expect(terms('House', 'house', '')).toHaveLength(1);
    // As people type them: the punctuation is not part of the word; inside one it is.
    expect(terms('house? (lake), mortgage,rates “the lake.”')[0]!.words).toEqual(['house', 'lake', 'mortgage', 'rates', 'the lake.']);
    expect(terms("don't node.js 1,000 c++ *bold* ¿casa?")[0]!.words).toEqual(["don't", 'node.js', '1,000', 'c++', 'bold', 'casa']);
    expect(terms('家')).toEqual([{ text: '家', words: ['家'] }]);
  });

  it('nothing to look for, too much of it, or too long is refused', () => {
    for (const q of [[], [''], ['a'], ['?!'], ['""']]) expect(searchTerms(q), JSON.stringify(q)).toHaveProperty('error');
    expect(searchTerms(['x'.repeat(101)])).toHaveProperty('error');
    expect(searchTerms(['x'.repeat(100)])).not.toHaveProperty('error');
    expect(searchTerms(['aa bb cc dd ee ff gg hh ii'])).toHaveProperty('error');
    expect(searchTerms(Array.from({ length: SEARCH_TERMS_MAX + 1 }, (_, i) => `word${i}`))).toHaveProperty('error');
  });
});

describe('the lines shown', () => {
  it('a match is marked where it is, whatever its capitals and accents; a word only from its start', () => {
    const marked = (text: string, ...words: string[]) => marksOf(text, words).map(([a, b]) => text.slice(a, b));
    expect(marked('Two HOUSES near the warehouse, one house', 'house')).toEqual(['HOUSE', 'house']);
    expect(marked('Un CAFÉ à Montréal', 'cafe', 'montreal')).toEqual(['CAFÉ', 'Montréal']);
    expect(marked('Cafe\u0301 ole', 'cafe')).toEqual(['Cafe\u0301']); // the accent with its letter
    expect(marked('real\n  estate', 'real estate')).toEqual(['real\n  estate']);
    expect(marked('我在看房子', '房子')).toEqual(['房子']);
    expect(marked('🏠🏠 house', 'house')).toEqual(['house']);
    expect(marked('the housing', 'house')).toEqual([]);
    // A mark that makes another letter of it is no accent.
    expect(marked('ハス', fold('バス'))).toEqual([]);
    expect(marked('バスに乗る', fold('バス'))).toEqual(['バス']);
    expect(fold('Les “prix” d’été')).toBe("les “prix” d'ete");
  });

  it('a long message is cut around its first match, and its marks still fit', () => {
    const text = `${'Something else entirely. '.repeat(20)}We looked at a **house** by the lake. ${'And more. '.repeat(40)}`;
    const l = shownLine(text, ['house']);
    expect(l.text.length).toBeLessThanOrEqual(201);
    expect(l.text).toMatch(/^….*We looked at a house by the lake\./);
    expect(l.marks.map(([a, b]) => l.text.slice(a, b))).toEqual(['house']);
    expect(shownLine('A house.', ['house'])).toEqual({ text: 'A house.', marks: [[2, 7]] });
  });

  it('a piece of a message: what is by the cut is never shown, since its label may be on the other side', () => {
    const cut = { start: true, end: false }, word = ['correct', 'horse42'].join('');
    for (const between of [`[the listing](https://homes.example/${'a'.repeat(600)})`, 'x'.repeat(600), 'then '.repeat(125)]) {
      const l = shownLine(` ${word} ${between} for the house by the lake`, ['house'], cut);
      expect(l.text, between.slice(0, 20)).not.toContain('horse42');
      expect(l.marks.map(([a, b]) => l.text.slice(a, b))).toEqual(['house']);
      expect(l.text).toMatch(/^….*house by the lake$/);
    }
    // The match itself masked, or the other end cut: nothing of either edge.
    expect(shownLine(`${word} ${'x'.repeat(600)} password: ${word}`, ['correct'], cut).text).not.toContain('horse42');
    expect(shownLine(`The house. ${'a'.repeat(580)} key half${'b'.repeat(30)}`, ['house'], { start: false, end: true }).text).not.toContain('bbb');
  });

  it('a password, a key and a web chat identity in the message are masked', () => {
    const secret = ['open', 'sesame', 'garden'].join('-'), key = 'Ab1'.repeat(30);
    const l = shownLine(`For the house portal: password=${secret} and ${key} by guest-${'a1'.repeat(12)}@hatchabot.invalid`, ['house']);
    expect(l.text).toContain('house portal');
    expect(l.text).not.toContain('sesame');
    expect(l.text).not.toContain('Ab1Ab1');
    expect(l.text).not.toContain('hatchabot.invalid');
  });
});

describe('the read in the container (SEARCH_SCRIPT)', () => {
  it('2026.9: current, earlier and archived conversations; who said it; not tools, scheduled runs or sub-agents', () => {
    const root = folder();
    database(root, {
      'agent:kitchen:main': [
        [ev('user', 'What did we say about real estate last year?', 1), ev('assistant', 'That real estate prices rise.', 2)],
        [ev('user', 'Hello', 100), ev('toolResult', 'real estate listings', 101), ev('assistant', [{ type: 'thinking', thinking: 'real estate' }, { type: 'text', text: 'Hi' }], 102)],
      ],
      'agent:kitchen:telegram:direct:777': [[ev('user', fromTelegram('777', 'Robin', 'Is REAL-ESTATE tax due? I mean real estate.'), 50)]],
      'agent:kitchen:cron:j1': [[ev('user', '[cron:j1 News] real estate news', 60), ev('assistant', 'real estate news', 61)]],
      'agent:kitchen:subagent:x': [[ev('assistant', 'real estate digging', 62)]],
    }, [
      { key: 'agent:kitchen:main', id: 'old1', events: [ev('user', 'my first real estate question', -500)], zstd: true },
      { key: 'agent:kitchen:cron:j1', id: 'old2', events: [ev('assistant', 'real estate again', -400)] },
    ]).close();
    const r = run(root, ['real estate']);
    expect(r.messages).toBe(4);
    expect(r.partial).toBe(false);
    expect(texts(r)).toEqual(['Is REAL-ESTATE tax due? I mean real estate.', 'What did we say about real estate last year?', 'my first real estate question', 'That real estate prices rise.']);
    expect(r.lines[0]).toMatchObject({ key: 'agent:kitchen:telegram:direct:777', role: 'user', senderId: '777', senderName: 'Robin', at: T0 + 50 * 60_000 });
  });

  it('all the words of one entry in one message; any of the entries', () => {
    const root = folder();
    database(root, { 'agent:kitchen:main': [[
      ev('user', 'a real problem', 1), ev('user', 'the estate was sold', 2), ev('user', 'an estate that is real', 3), ev('user', 'the mortgage rate', 4), ev('user', 'the warehouse', 5),
    ]] }).close();
    const r = run(root, ['real estate', 'mortgage', 'house']);
    expect(texts(r)).toEqual(['the mortgage rate', 'an estate that is real']);
    expect(r.byTerm).toEqual([1, 1, 0]);
    expect(r.lines.map((l) => l.terms)).toEqual([[1], [0]]);
    expect(run(root, ['"real estate"']).messages).toBe(0);
  });

  it('accents and capitals do not matter, in the words asked for or in the message', () => {
    const root = folder();
    database(root, { 'agent:kitchen:main': [[ev('user', 'À Montréal, le PRIX d’une maison', 1), ev('user', 'cafe society', 2), ev('user', '我在看房子', 3)]] }).close();
    expect(run(root, ['montreal']).messages).toBe(1);
    expect(run(root, ["prix d'une"]).messages).toBe(1);
    expect(run(root, ['CAFÉ']).messages).toBe(1);
    expect(run(root, ['房子']).messages).toBe(1);
  });

  it('a message OpenClaw wrote again under a new id counts once', () => {
    const root = folder();
    const m = { type: 'message', timestamp: at(1), message: { role: 'user', content: 'the lake house', timestamp: T0 } };
    database(root, { 'agent:kitchen:main': [[JSON.stringify({ ...m, id: 'a' }), JSON.stringify({ ...m, id: 'b', timestamp: at(9) })]] }).close();
    expect(run(root, ['lake']).messages).toBe(1);
  });

  it('a delivered reply, recorded twice, counts once; the same words another day are another message', () => {
    const root = folder();
    const reply = (min: number, more: object = {}) => JSON.stringify({ type: 'message', id: `r${++n}`, timestamp: at(min), message: { role: 'assistant', content: [{ type: 'text', text: 'The blue house.' }], timestamp: T0 + min * 60_000, ...more } });
    database(root, { 'agent:kitchen:main': [[ev('user', 'which?', 0), reply(1), reply(1.02, { model: 'delivery-mirror' }), ev('user', 'again?', 2000), reply(2001)]] }).close();
    expect(run(root, ['house'])).toMatchObject({ messages: 2, byTerm: [2] });
  });

  it("the agent's answer to a scheduled run in an ordinary chat is left out; what follows a person's next message is not", () => {
    const root = folder();
    database(root, { 'agent:kitchen:main': [[
      ev('user', '[cron:j1 News] give the news', 1), ev('assistant', 'house prices rise', 2), ev('user', '[heartbeat] check', 3), ev('assistant', 'house checked', 4),
      ev('user', 'hello', 5), ev('assistant', 'Your house is fine.', 6),
    ]] }).close();
    expect(texts(run(root, ['house']))).toEqual(['Your house is fine.']);
  });

  it('an agent named after one of those is searched like any other', () => {
    const root = folder();
    database(root, { 'agent:cron:main': [[ev('user', 'the house', 1)]], 'agent:cron:cron:j1': [[ev('assistant', 'the house', 2)]] }).close();
    expect(run(root, ['house']).messages).toBe(1);
  });

  it('a record that unpacks to far more than any message is left out, and said', () => {
    const root = folder();
    const db = database(root, { 'agent:kitchen:main': [[ev('user', 'the house', 1)]] });
    db.prepare('INSERT INTO transcript_events VALUES (?, 9, NULL, ?)').run('w1', zstdCompressSync(Buffer.alloc(40 * 1048576, 32)));
    db.close();
    expect(run(root, ['house'])).toMatchObject({ messages: 1, partial: true });
  });

  it('a guest: only the conversations named, and never one whose key is not known', () => {
    const root = folder();
    const db = database(root, {
      'agent:kitchen:main': [[ev('user', "the owner's house", 1)]],
      'agent:kitchen:guest:0123456789abcdef': [[ev('user', "the guest's old house", 2)], [ev('user', "the guest's house", 3)]],
    }, [{ key: 'agent:kitchen:main', id: 'o', events: [ev('user', "the owner's archived house")] }]);
    db.prepare('INSERT INTO transcript_events VALUES (?, 0, ?, NULL)').run('unknown', ev('user', 'a house of nobody known', 4));
    db.close();
    mkdirSync(join(root, 'kitchen', 'sessions'));
    writeFileSync(join(root, 'kitchen', 'sessions', 'f1.jsonl.reset.2026-01-01T00-00-00'), ev('user', 'a house in a file', 5));
    expect(texts(run(root, ['house'], ['agent:kitchen:guest:0123456789abcdef']))).toEqual(["the guest's house", "the guest's old house"]);
    expect(run(root, ['house']).messages).toBe(6);
    expect(run(root, ['house'], []).messages).toBe(0);
  });

  it('2026.7: the files, reset ones too, each by its own key; not a scheduled run, a deleted chat, or one the database holds', () => {
    const root = folder(), dir = join(root, 'kitchen', 'sessions');
    const guest = 'agent:kitchen:web:0123456789abcdef';
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ 'agent:kitchen:main': { sessionId: 's1' }, 'agent:kitchen:cron:j': { sessionId: 's2' } }));
    const file = (name: string, ...events: string[]) => writeFileSync(join(dir, name), events.join('\n'));
    file('s1.jsonl', ev('user', 'house one', 1), '', ev('assistant', 'fine', 2));
    file('s2.jsonl', ev('assistant', 'house of the task', 3));
    file('s3.jsonl.reset.2026-01-01T00-00-00', ev('user', '[Robin via the web app] house three', 4));
    file('s3.trajectory.jsonl', JSON.stringify({ type: 'session.started', sessionKey: guest }), ev('user', 'house in a log'));
    file('s4.jsonl.reset.2026-01-02T00-00-00', ev('user', '[cron:j Task] go', 5), ev('assistant', 'house of an old task', 6));
    file('s5.jsonl.deleted.2026-01-02T00-00-00', ev('user', 'house deleted', 7));
    expect(texts(run(root, ['house']))).toEqual(['house three', 'house one']);
    expect(texts(run(root, ['house'], [guest]))).toEqual(['house three']);
    // The same agent after its upgrade: the database holds s1 now.
    const db = database(root, {});
    db.prepare('INSERT INTO transcript_events VALUES (?, 0, ?, NULL)').run('s1', ev('user', 'house one, moved', 1));
    db.close();
    expect(texts(run(root, ['house']))).toEqual(['house three', 'house one, moved']);
  });

  it('the newest three of each side are handed back, all are counted, and only the text around a match', () => {
    const root = folder();
    const long = `${'x y '.repeat(2000)}the house${' z w'.repeat(2000)}`;
    database(root, { 'agent:kitchen:main': [[...Array.from({ length: 10 }, (_, i) => ev(i % 2 ? 'assistant' : 'user', `house ${i}`, i)), ev('user', long, 20)]] }).close();
    const r = run(root, ['house']);
    expect(r.messages).toBe(11);
    expect(r.lines.map((l) => l.text.length > 100 ? 'long' : l.text)).toEqual(['long', 'house 8', 'house 6', 'house 9', 'house 7', 'house 5']);
    expect(r.lines[0]!.text.length).toBeLessThanOrEqual(1200);
    expect(r.lines[0]!.text).toContain('the house');
  });

  it('out of time, or a record it cannot read: says it is not the whole of it', () => {
    const root = folder();
    const db = database(root, { 'agent:kitchen:main': [[ev('user', 'the house', 1)]] });
    expect(run(root, ['house'], null, -1)).toMatchObject({ messages: 0, partial: true });
    db.prepare('INSERT INTO transcript_events VALUES (?, 9, NULL, ?)').run('w1', Buffer.from('damaged'));
    db.close();
    expect(run(root, ['house'])).toMatchObject({ messages: 1, partial: true });
  });

  it('an agent with no conversations finds nothing; a store that is damaged is an error, not nothing', () => {
    const root = folder();
    expect(run(root, ['house'])).toMatchObject({ messages: 0, partial: false });
    mkdirSync(join(root, 'kitchen', 'agent'), { recursive: true });
    writeFileSync(join(root, 'kitchen', 'agent', 'openclaw-agent.sqlite'), 'not a database, but as long as one would be '.repeat(100));
    expect(() => execFileSync('bash', ['-c', searchShell('kitchen', terms('house'), null)], { env: { ...process.env, AGENTS_DIR: root }, stdio: 'pipe' })).toThrow(/search failed: the agent database/);
  });

  it('a stopped agent: its database in a folder nothing can be written to', () => {
    const root = folder();
    database(root, { 'agent:kitchen:main': [[ev('user', 'the house', 1)]] }).pragma('journal_mode = WAL');
    const dir = join(root, 'kitchen', 'agent');
    const db = new Database(join(dir, 'openclaw-agent.sqlite')); db.pragma('wal_checkpoint(TRUNCATE)'); db.close();
    chmodSync(dir, 0o500);
    try { expect(run(root, ['house']).messages).toBe(1); } finally { chmodSync(dir, 0o700); }
  });

  it('nothing asked for is written in the shell, and a slug that is none is refused', () => {
    expect(searchShell('kitchen', terms("x'; rm -rf / #"), null)).not.toContain('rm -rf');
    expect(() => searchShell("bad'slug", terms('house'), null)).toThrow();
  });
});

describe("an agent's answer is not trusted (parseSearch)", () => {
  it('held to its shape and sizes', () => {
    for (const s of ['', 'junk', 'null', '[]', '{"v":2,"lines":[]}', '{"v":1}']) expect(parseSearch(s, 1), s).toBeUndefined();
    const r = parseSearch(JSON.stringify({ v: 1, n: -3, by: ['x', 5, 7], partial: 'yes', lines: [
      null, { r: 'system', t: 'x' }, { r: 'user', t: 5 },
      { r: 'user', t: 'y'.repeat(9000), k: 'k'.repeat(900), at: 9e15, m: [0, 7, -1, 'a'], sn: 'Rob\nin', si: 5 },
      ...Array.from({ length: 50 }, () => ({ r: 'assistant', t: 'z', at: 1 })),
    ] }), 2)!;
    expect(r).toMatchObject({ messages: 0, byTerm: [0, 5], partial: false });
    expect(r.lines).toHaveLength(3);
    expect(r.lines[0]).toMatchObject({ at: 0, terms: [0], senderName: 'Rob in' });
    expect(r.lines[0]!.text).toHaveLength(1200);
    expect(r.lines[0]!.key).toHaveLength(300);
  });
});

// ---------------------------------------------------------------------------

const OWNER = 'owner-find', GUEST = 'guest-find', MEMBER = 'member-find', STRANGER = 'stranger-find';
afterEach(() => { vi.useRealTimers(); });
type Found = { messages: number; lines?: object[]; by?: number[]; partial?: boolean };
async function world() {
  const { store, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' });
  const found: Record<string, Found | (() => unknown)> = {}, reads: Array<{ ref: string; how: 'running' | 'volume'; readOnly?: boolean; ask: { terms: string[][]; keys: string[] | null } }> = [];
  const answer = (how: 'running' | 'volume') => async (ref: string, script: string, opts?: { readOnly?: boolean }) => {
    const ask = /ASK_B64='([^']+)'/.exec(script)?.[1];
    if (!ask) return { code: 0, stdout: '', stderr: '' };
    reads.push({ ref, how, ...(opts?.readOnly ? { readOnly: true } : {}), ask: JSON.parse(Buffer.from(ask, 'base64').toString()) });
    const r = found[ref];
    if (typeof r === 'function') return r();
    return { code: 0, stderr: '', stdout: JSON.stringify({ v: 1, n: r?.messages ?? 0, by: r?.by ?? [r?.messages ?? 0], lines: r?.lines ?? [], partial: r?.partial ?? false }) };
  };
  onShell(provider, answer('running') as never, { volume: answer('volume') as never });
  const start = vi.spyOn(provider, 'start');
  await register({ channel: { kind: 'telegram', pool: { owns: () => false } } as never });
  const agent = (id: string, name: string, o: Partial<Agent> = {}) => store.insertAgent({
    id, ownerId: OWNER, name, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: `mock://${id}`,
    persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now', ...o,
  } as never);
  const search = async (who: string, q = 'q=house', status = 200) => {
    const r = await f.inject({ method: 'GET', url: `/v1/conversations/search?${q}`, headers: { 'x-hatchabot-owner': who } });
    expect(r.statusCode, r.body).toBe(status);
    return r.json() as SearchAnswer & { error?: string };
  };
  return { store, provider, f, found, reads, start, agent, search };
}
const say = (r: 'user' | 'assistant', t: string, min: number, more: object = {}) => ({ k: 'agent:x:main', r, t, at: T0 + min * 60_000, m: [0], ...more });

describe('GET /v1/conversations/search', () => {
  it("the owner's agents that match, likeliest first, asleep and archived ones read from their volume, read-only, and none woken", async () => {
    const w = await world();
    w.agent('garden', 'Garden Helper'); w.agent('homes', 'Home Finder', { state: 'STOPPED' as never, icon: '🏠' });
    w.agent('old', 'Old Project', { state: 'ARCHIVED' as never }); w.agent('meals', 'Meal Planner');
    w.store.setHibernated('homes', new Date().toISOString());
    w.found['mock://garden'] = { messages: 9, lines: [say('assistant', 'A house plant likes light.', 5)] };
    w.found['mock://homes'] = { messages: 2, lines: [say('user', 'Which house is nearest the lake?', 3), say('assistant', 'The blue house.', 4)] };
    w.found['mock://old'] = { messages: 1, lines: [say('assistant', 'An old house.', 1)] };
    const r = await w.search(OWNER);
    expect(r.agents.map((a) => [a.name, a.state, a.messages])).toEqual([['Home Finder', 'asleep', 2], ['Garden Helper', undefined, 9], ['Old Project', 'archived', 1]]);
    expect(r).toMatchObject({ searched: 4, missed: [] });
    expect(r.agents[0]).toMatchObject({ icon: '🏠', matched: ['house'], at: at(4), lines: [
      { by: 'agent', at: at(4), text: 'The blue house.', marks: [[9, 14]] }, { by: 'you', at: at(3), text: 'Which house is nearest the lake?', marks: [[6, 11]] },
    ] });
    expect(Object.fromEntries(w.reads.map((x) => [x.ref, x.how]))).toEqual({ 'mock://garden': 'running', 'mock://meals': 'running', 'mock://homes': 'volume', 'mock://old': 'volume' });
    expect(w.reads.filter((x) => x.how === 'volume').every((x) => x.readOnly)).toBe(true);
    expect(w.start).not.toHaveBeenCalled();
  });

  it('an agent that holds more of the things asked for comes before one with more messages', async () => {
    const w = await world();
    w.agent('a1', 'One'); w.agent('a2', 'Two');
    w.found['mock://a1'] = { messages: 50, by: [50, 0], lines: [say('user', 'house', 1)] };
    w.found['mock://a2'] = { messages: 2, by: [1, 1], lines: [say('assistant', 'house', 1)] };
    const r = await w.search(OWNER, 'q=house&q=Mortgage%20rate');
    expect(r.agents.map((a) => [a.name, a.matched])).toEqual([['Two', ['house', 'Mortgage rate']], ['One', ['house']]]);
    expect(w.reads[0]!.ask.terms).toEqual([['house'], ['mortgage', 'rate']]);
  });

  it('a guest reads only their own conversations; a member with no web chat and a stranger none; whose words they were is said', async () => {
    const w = await world();
    w.agent('homes', 'Home Finder');
    const key = guestConsoleSessionKey(w.store.ensureGatewayAccess('homes').token, 'homes', GUEST);
    w.store.insertMembership({ id: 'm1', agentId: 'homes', userId: GUEST, role: 'user', displayName: 'Sam', status: 'active', webChat: true });
    w.store.insertMembership({ id: 'm2', agentId: 'homes', userId: MEMBER, role: 'user', displayName: 'Robin', channelUserId: '4242', status: 'active' });
    w.found['mock://homes'] = { messages: 3, lines: [say('user', 'a house', 3, { k: key }), say('user', 'the house', 2, { k: 'agent:homes:telegram:direct:4242', si: '4242', sn: 'R' }), say('user', 'their house', 1, { k: 'agent:homes:guest:ffffffffffffffff' })] };
    expect((await w.search(OWNER)).agents[0]!.lines.map((l) => [l.by, l.name])).toEqual([['person', 'Sam'], ['person', 'Robin'], ['person', 'Someone']]);
    expect(w.reads.at(-1)!.ask.keys).toBeNull();
    expect((await w.search(GUEST)).agents[0]!.lines[0]).toMatchObject({ by: 'you', text: 'a house' });
    expect(w.reads.at(-1)!.ask.keys).toContain(key);
    expect(w.reads.at(-1)!.ask.keys).toHaveLength(2);
    const before = w.reads.length;
    for (const who of [MEMBER, STRANGER]) expect(await w.search(who)).toEqual({ agents: [], searched: 0, missed: [] });
    expect(w.reads).toHaveLength(before);
  });

  it("the owner's own web chat is theirs", async () => {
    const w = await world();
    w.agent('homes', 'Home Finder');
    w.found['mock://homes'] = { messages: 1, lines: [say('user', 'a house', 1, { k: webChatStoreKey('homes', OWNER, 'owner') })] };
    expect((await w.search(OWNER)).agents[0]!.lines[0]).toMatchObject({ by: 'you', text: 'a house' });
  });

  it('an agent that stops while others are read is read as it is by then', async () => {
    const w = await world();
    for (let i = 0; i < 5; i++) w.agent(`a${i}`, `Agent ${i}`);
    let stopped = false;
    for (let i = 0; i < 5; i++) w.found[`mock://a${i}`] = async () => {
      if (!stopped) { stopped = true; const waiting = ['a0', 'a1', 'a2', 'a3', 'a4'].find((id) => !w.reads.some((r) => r.ref === `mock://${id}`))!; w.store.setAgentState(waiting, 'STOPPED'); }
      await new Promise((r) => setTimeout(r, 20));
      return { code: 0, stderr: '', stdout: JSON.stringify({ v: 1, n: 1, by: [1], lines: [say('user', 'house', 1)] }) };
    };
    expect(await w.search(OWNER)).toMatchObject({ searched: 5, missed: [] });
    expect(w.reads.filter((r) => r.how === 'volume')).toHaveLength(1);
  });

  it('reads that never end hold a search no longer than its time', async () => {
    const w = await world();
    for (let i = 0; i < 6; i++) { w.agent(`a${i}`, `Agent ${i}`, { state: 'STOPPED' as never }); w.found[`mock://a${i}`] = () => new Promise(() => {}); }
    const search = createConversationSearch({
      store: w.store, providerFor: () => w.provider, viewerOf: (_, me) => ({ kind: 'owner', userId: me }), peopleOf: () => ({ byChannelId: new Map(), byKey: new Map() }),
    });
    vi.useFakeTimers();
    const answer = search(OWNER, terms('house'));
    await vi.advanceTimersByTimeAsync(SEARCH_MS);
    expect((await answer).missed.map((m) => m.why).sort()).toEqual([...Array(3).fill('its machine did not answer in time'), ...Array(3).fill('the search ran out of time')]);
  });

  it('web chat taken away while it was being read: nothing of it is shown', async () => {
    const w = await world();
    w.agent('homes', 'Home Finder');
    w.store.ensureGatewayAccess('homes');
    w.store.insertMembership({ id: 'm1', agentId: 'homes', userId: GUEST, role: 'user', displayName: 'Sam', status: 'active', webChat: true });
    let taken: unknown;
    w.found['mock://homes'] = () => {
      taken = w.store.setMembershipWebChat('homes', GUEST, false);
      return { code: 0, stderr: '', stdout: JSON.stringify({ v: 1, n: 1, by: [1], lines: [say('user', 'house', 1)] }) };
    };
    expect(await w.search(GUEST)).toEqual({ agents: [], searched: 0, missed: [] });
    expect(taken).toBeTruthy();
  });

  it('an agent that could not be read is named with why, and hides no other', async () => {
    const w = await world();
    for (const id of ['ok', 'dead', 'junk', 'lost', 'slow', 'part']) w.agent(id, id);
    w.found['mock://ok'] = { messages: 1, lines: [say('user', 'house', 1)] };
    w.found['mock://part'] = { messages: 0, partial: true };
    w.found['mock://dead'] = () => { throw new Error('ssh: no route'); };
    w.found['mock://junk'] = () => ({ code: 3, stdout: '', stderr: 'search failed' });
    w.found['mock://lost'] = () => ({ code: 1, stdout: '', stderr: '', volumeMissing: true });
    w.found['mock://slow'] = () => ({ code: 1, stdout: '', stderr: '', timedOut: true });
    const r = await w.search(OWNER);
    expect(r.agents.map((a) => a.id)).toEqual(['ok']);
    expect(r.searched).toBe(2);
    expect(Object.fromEntries(r.missed.map((m) => [m.id, m.why]))).toEqual({
      dead: 'its machine is not answering', junk: 'its conversations could not be read', lost: 'its stored data is not on its machine',
      slow: 'its machine did not answer in time', part: 'only part of its conversations could be read',
    });
  });

  it('an agent busy with another operation (a move, a restore) is not read, and said', async () => {
    const w = await world();
    w.agent('homes', 'Home Finder', { state: 'STOPPED' as never });
    const release = markBusy('homes');
    try { expect(await w.search(OWNER)).toEqual({ agents: [], searched: 0, missed: [{ id: 'homes', name: 'Home Finder', why: 'it is busy with another operation' }] }); }
    finally { release(); }
    expect(w.reads).toEqual([]);
  });

  it("the manager's own chats are searched from the page, and left out of its own search", async () => {
    const w = await world();
    w.agent('ops', 'Hatchabot', { ops: true } as never); w.agent('homes', 'Home Finder');
    await w.search(OWNER, 'q=house&manager=0');
    expect(w.reads.map((x) => x.ref)).toEqual(['mock://homes']);
    await w.search(OWNER);
    expect(w.reads.map((x) => x.ref).sort()).toEqual(['mock://homes', 'mock://homes', 'mock://ops']);
  });

  it('nothing to look for is refused, and reads nothing', async () => {
    const w = await world();
    w.agent('homes', 'Home Finder');
    for (const q of ['', 'q=', 'q=a', `q=${'x'.repeat(101)}`]) expect((await w.search(OWNER, q, 400)).error).toBeTruthy();
    expect(w.reads).toEqual([]);
  });
});

describe('the Hatchabot agent (search_conversations)', () => {
  const call = (input: Record<string, unknown>) => REST_BY_NAME.get('search_conversations')!.call({ input, resolve: async () => { throw new Error(); }, get: async () => [] });
  it('asks for each way to say it, and never in its own chats', async () => {
    expect(await call({ words: ['real estate', ' R&D ', ''] })).toEqual({ method: 'GET', path: '/v1/conversations/search?manager=0&q=real%20estate&q=R%26D' });
    expect(() => call({ words: [] })).toThrow('Missing words');
    expect(REST_BY_NAME.get('search_conversations')!.tier).toBe('read');
  });
});
