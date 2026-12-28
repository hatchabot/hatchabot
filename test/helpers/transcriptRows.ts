import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect } from 'vitest';
import { as, type World } from '../support/world.js';
import { usageReaderFixture } from './usageReader.js';

/**
 * Made-up conversations as OpenClaw 2026.9 keeps them in an agent's database,
 * and what the usage reader finds in them (the real script, USAGE_READER_SCRIPT).
 */
export const MODEL = 'claude-opus-5-5';
export type Part = { type: string; [k: string]: unknown };
export interface Entry { type: string; id?: string; timestamp: string; message?: { role: string; timestamp?: number; content: Part[]; [k: string]: unknown }; [k: string]: unknown }
/** An entry of the conversation `s` (else the one there is, s1). */
export type Row = Entry & { s?: string };

export const text = (s: string): Part => ({ type: 'text', text: s });
export const entry = (at: number, message: Record<string, unknown>): Entry => ({ type: 'message', id: randomUUID(), timestamp: new Date(at).toISOString(), message: { timestamp: at, ...message } as Entry['message'] });
export const usage = (output = 500) => ({ input: 0, output, cacheRead: 100_000, cacheWrite: 2000, totalTokens: 102_000 + output });
/** One call: 102,500 tokens, $0.04 at Opus 5.5's prices. */
export const reply = (at: number, words: string, more: Record<string, unknown> = {}) => entry(at, {
  role: 'assistant', provider: 'anthropic', model: MODEL, stopReason: 'stop', responseId: `msg_made_up_${at}_${words}`, usage: usage(),
  content: [{ type: 'thinking', thinking: '', thinkingSignature: `made-up ${words}` }, text(words)], ...more,
});

/** `rows` as an agent's database holds them, in this order; `key`: the store key of the conversation s1. */
export function database(file: string, rows: Row[], key = '') {
  const db = new Database(file);
  db.exec(`CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, session_key TEXT NOT NULL);
    CREATE TABLE transcript_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT, event_zstd BLOB, created_at INTEGER NOT NULL, PRIMARY KEY (session_id, seq));
    CREATE TABLE session_transcript_archives (session_id TEXT, session_key TEXT, encoding TEXT, archive_blob BLOB);`);
  if (key) db.prepare('INSERT INTO session_windows VALUES (?, ?)').run('s1', key);
  const put = db.prepare('INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)');
  db.transaction(() => rows.forEach(({ s = 's1', ...e }, i) => put.run(s, i + 1, JSON.stringify(e), Date.parse(e.timestamp))))();
  db.close();
}

/** What the usage reader finds at `now` in an agent whose database holds `rows`. */
export function reading(rows: Row[], now: number) {
  const { root, read } = usageReaderFixture();
  mkdirSync(join(root, 'trip-planner', 'agent'), { recursive: true });
  database(join(root, 'trip-planner', 'agent', 'openclaw-agent.sqlite'), rows);
  const r = read({ before: `Date.now = () => ${now};` });
  expect(r.code, r.stderr).toBe(0);
  return r.out;
}

/** The usage pass, run at once, with what it finds in these agents' transcripts from here on (by agent id). */
export async function usagePass(w: World, found: Record<string, unknown>) {
  for (const [id, r] of Object.entries(found)) w.provider.usage.set(w.store.getAgent(id)!.runtimeRef!, r);
  const pass = await w.f.inject({ method: 'POST', url: '/v1/ai-profiles/usage/sample', headers: as() });
  expect(pass.statusCode, pass.body).toBe(200);
}
