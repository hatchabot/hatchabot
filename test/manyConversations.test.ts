/**
 * An agent with many conversations, read through the Docker client's own limit
 * on what a command may print (8 MB). OpenClaw keeps a record per
 * conversation; every record was printed whole, and past the limit nothing of
 * it was kept: no red dot, no "last active", nothing in Recent, and no
 * unattended rebuild ever again, with nothing said (HB-2216). Only the fields
 * Hatchabot uses are printed.
 *
 * The Docker provider is the real one; its `docker` is a stand-in that runs the
 * command here, with the fixture's folder as the agent's home. The records are
 * made up; how large a real one is, is not known here.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/domain/types.js';
import { pickAutoRebuilds, type RebuildCandidate } from '../src/domain/rebuildPolicy.js';
import { createConversations } from '../src/orchestrator/conversation/conversations.js';
import { sessionsReadShell, type SessionEntry } from '../src/orchestrator/conversation/unread.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { Store } from '../src/store/store.js';
import { readerHome, shellWord } from './helpers/scriptEnv.js';

const OWNER = 'owner-household', NOW = Date.now(), MINUTE = 60_000;
const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

/** A record with every field that is used, by SessionEntry's own type (and the people roster's chatType): one added there is asked of the reader too. */
type Whole<T> = { [K in keyof T]-?: NonNullable<T[K]> extends object ? Whole<NonNullable<T[K]>> : NonNullable<T[K]> };
const USED: Whole<Omit<SessionEntry, 'quietTask'>> & { chatType: string } = {
  updatedAt: NOW - 3 * MINUTE, lastInteractionAt: NOW - 4 * MINUTE, lastTo: 'telegram:4201', lastChannel: 'telegram', chatType: 'direct',
  origin: { from: 'telegram:4201', provider: 'telegram' }, delivery: { kind: 'channel', channel: 'telegram' },
};
/** 300 conversations with 40 KB each of what is not used: 12 MB. The newest is one held in the console, two minutes ago. */
const records = (): Array<[string, Record<string, unknown>]> => Array.from({ length: 300 }, (_, i) => [`agent:garden:web:${i}`, {
  ...(i === 0 ? { updatedAt: NOW - 2 * MINUTE, delivery: { kind: 'none', note: 'x' } } : { ...USED, updatedAt: NOW - (i + 2) * MINUTE, origin: { ...USED.origin, label: 'A visitor' } }),
  prompt: 'You look after the garden. '.repeat(1500),
}]);

function world(kind: 'the SQLite store (2026.8 on)' | 'sessions.json (2026.7)') {
  const home = readerHome('hb-many-');
  homes.push(home);
  const base = join(home, 'agents', 'garden');
  mkdirSync(join(base, 'agent'), { recursive: true });
  mkdirSync(join(base, 'sessions'), { recursive: true });
  if (kind.startsWith('sessions')) writeFileSync(join(base, 'sessions', 'sessions.json'), JSON.stringify(Object.fromEntries(records())));
  else {
    const db = new Database(join(base, 'agent', 'openclaw-agent.sqlite'));
    db.exec('CREATE TABLE session_nodes (session_key TEXT PRIMARY KEY, entry_json TEXT NOT NULL)');
    const put = db.prepare('INSERT INTO session_nodes VALUES (?, ?)');
    db.transaction(() => { for (const [key, r] of records()) put.run(key, JSON.stringify(r)); })();
    db.close();
  }
  // docker exec <container> bash -c <script>, run in the fixture's folder.
  const docker = join(home, 'docker');
  writeFileSync(docker, `#!/bin/bash\ncd "$(dirname "$0")" && HOME=$PWD PATH=${shellWord(dirname(process.execPath))}:/usr/bin:/bin exec "$3" "$4" "\${5//\\/home\\/node\\/.openclaw/.}"\n`, { mode: 0o755 });
  const provider = new LocalDockerProvider({ docker, volumeEvent: () => {} });
  const store = new Store(new Database(':memory:'));
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Garden Notes', slug: 'garden', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: 'docker://garden', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
  return { store, agent: store.getAgent('a1') as Agent, conversations: createConversations({ store, providerFor: () => provider }), provider, home };
}

describe.each(['the SQLite store (2026.8 on)', 'sessions.json (2026.7)'] as const)('an agent with 12 MB of conversation records, in %s', (kind) => {
  it('still shows its red dot and when it was last active, and is still rebuilt unattended', async () => {
    const { store, agent, conversations } = world(kind);
    store.setAgentSeen(OWNER, 'a1', NOW - 10 * MINUTE);
    expect(await conversations.unreadNow(agent, OWNER)).toBe(true);
    expect(await conversations.lastActiveFor(agent)).toBe(new Date(NOW - 2 * MINUTE).toISOString());
    const activity = await conversations.activityEvidence(agent);
    expect(activity).toEqual({ read: true, lastActiveAt: new Date(NOW - 2 * MINUTE).toISOString() });
    // An hour on, idle, with a rebuild it needs: picked. One whose conversations cannot be read never is.
    const later = new Date(NOW + 60 * MINUTE);
    const candidate: RebuildCandidate = { id: 'a1', state: 'RUNNING', busy: false, need: { level: 'required', reasons: ['its settings changed'] }, lastActiveAt: activity.lastActiveAt, activityRead: activity.read };
    expect(pickAutoRebuilds([candidate], 'required-only', later)).toEqual(['a1']);
    expect(pickAutoRebuilds([{ ...candidate, activityRead: false }], 'required-only', later)).toEqual([]);
  });

  it('prints each conversation with what is used of it, and no more', async () => {
    const res = await world(kind).provider.execShell('docker://garden', sessionsReadShell('garden'));
    expect(res.code).toBe(0);
    const read = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(Object.keys(read)).toHaveLength(300);
    expect(read['agent:garden:web:0']).toEqual({ updatedAt: NOW - 2 * MINUTE, delivery: { kind: 'none' } });
    expect(read['agent:garden:web:1']).toEqual(USED);
    expect(res.stdout.length / 300).toBeLessThan(400);
  });
});

it('a store that could not be read is not an agent with no conversations: nothing is known of it, and it is not taken for idle', async () => {
  const { agent, conversations, home } = world('the SQLite store (2026.8 on)');
  writeFileSync(join(home, 'agents', 'garden', 'agent', 'openclaw-agent.sqlite'), 'not a database, or one that is locked');
  expect(await conversations.activityEvidence(agent)).toEqual({ read: false });
  expect(await conversations.readSessions(agent)).toBeUndefined();
});
