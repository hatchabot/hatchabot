/**
 * The chat history of an agent that is not running (HB-2105): stopped, asleep
 * or archived, on OpenClaw 2026.9, whose conversations are in a WAL database.
 *
 * Through the routes (Stop, Archive, 💬 Download, the web chat's log, the
 * archive viewer), with the real reader scripts run by the real bash and node
 * over a folder that stands for the volume, read-only whenever Hatchabot
 * mounts it so.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { webChatStoreKey } from '../src/orchestrator/conversation/webChat.js';
import { contextStats } from '../src/orchestrator/memory/transcript.js';
import { asReadOnlyMount } from './helpers/readOnlyMount.js';
import { ScriptAgent } from './helpers/scriptAgent.js';
import { testWorld, MemSecrets } from './helpers/testWorld.js';
import { seedRunningAgent, as, OWNER, type World } from './support/world.js';

const tmp: string[] = [];
const temp = (name: string) => { const d = mkdtempSync(join(tmpdir(), name)); tmp.push(d); return d; };
afterEach(() => { for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true }); });

const READERS = /hatchabot-(transcript|webchat|inspect)-/;

/** An agent whose volume is a folder, and the /tmp of what reads it. */
function volumeAgent() {
  const root = temp('hb-history-'), scratch = temp('hb-history-tmp-');
  const agentDir = join(root, '.openclaw/agents/kitchen/agent');
  /** Code the scripts' node runs first: what the machine is like. */
  const machine = { js: '' };
  const provider = new ScriptAgent((script, { readOnly }) => {
    if (!READERS.test(script)) return undefined;
    const pre = join(root, 'machine.cjs');
    writeFileSync(pre, machine.js);
    const run = () => {
      const r = spawnSync('bash', ['-c', script.split('T=/tmp/').join(`T=${scratch}/`)], {
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, TMPDIR: scratch, AGENTS_DIR: join(root, '.openclaw/agents'), NODE_OPTIONS: `--require ${pre}` },
      });
      return { code: r.status ?? 1, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
    };
    return readOnly ? asReadOnlyMount(agentDir, run) : run();
  });
  return { provider, scratch, agentDir, machine };
}

/**
 * How the agent's process left its database: 'clean', closed (no -wal);
 * 'killed', its -wal and -shm still there; 'wal', the -wal alone (such a
 * volume copied without the -shm, which holds nothing of its own).
 */
async function world(left: 'clean' | 'killed' | 'wal' = 'clean') {
  const { provider, scratch, agentDir, machine } = volumeAgent();
  const w = testWorld({ localOwner: OWNER, provider, secrets: new MemSecrets() });
  w.store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  await w.secrets.put('ai/p1', 'made-up-key');
  await w.register();
  await seedRunningAgent({ ...w, owner: OWNER } as unknown as World, { id: 'a1', slug: 'kitchen' });

  mkdirSync(agentDir, { recursive: true });
  const live = join(temp('hb-history-live-'), 'live.sqlite'), file = join(agentDir, 'openclaw-agent.sqlite');
  const db = new Database(live);
  db.pragma('journal_mode = WAL');
  db.pragma('wal_autocheckpoint = 0');
  db.exec(`CREATE TABLE session_nodes (session_key TEXT, current_session_id TEXT);
    CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, session_key TEXT NOT NULL);
    CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB);
    CREATE TABLE session_transcript_archives (session_id TEXT, session_key TEXT, encoding TEXT, archive_blob BLOB);`);
  const web = webChatStoreKey('kitchen', OWNER, 'owner');
  for (const [session, key] of [['s-main', 'agent:kitchen:main'], ['s-web', web]] as const) {
    db.prepare('INSERT INTO session_nodes VALUES (?, ?)').run(key, session);
    db.prepare('INSERT INTO session_windows VALUES (?, ?)').run(session, key);
  }
  let n = 0;
  const say = (session: string, role: string, content: string) => db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, NULL)')
    .run(session, ++n, JSON.stringify({ type: 'message', timestamp: `2026-12-20T10:0${n}:00Z`, message: { role, content } }));
  say('s-main', 'user', 'what is for dinner?'); say('s-main', 'assistant', 'Leek soup.');
  say('s-web', 'user', 'and tomorrow?'); say('s-web', 'assistant', 'Risotto.');
  // What was said last is in the -wal alone until the agent closes its database.
  db.pragma('wal_checkpoint(TRUNCATE)');
  say('s-main', 'assistant', 'With a lemon.'); say('s-web', 'assistant', 'With peas.');
  if (left === 'clean') db.close();
  for (const f of left === 'clean' ? [''] : left === 'wal' ? ['', '-wal'] : ['', '-wal', '-shm']) copyFileSync(live + f, file + f);
  if (left !== 'clean') db.close();
  expect(readFileSync(file).includes('With a lemon.'), 'in the database file itself').toBe(left === 'clean');

  const files = () => Object.fromEntries(readdirSync(agentDir).sort().map((f) => [f, readFileSync(join(agentDir, f)).toString('base64')]));
  const was = files();
  const get = async (url: string) => { const r = await w.f.inject({ method: 'GET', url, headers: as() }); return { code: r.statusCode, body: r.body }; };
  const post = async (url: string) => { const r = await w.f.inject({ method: 'POST', url, headers: as(), payload: {} }); expect(r.statusCode, r.body).toBeLessThan(300); };
  const lines = (r: { code: number; body: string }, ...said: string[]) => (r.code === 200 ? said.filter((t) => r.body.includes(t)) : r);
  return {
    ...w, provider, machine, file, get, post,
    /** What each reader shows of what was said, the last lines too. */
    history: async () => ({
      download: lines(await get('/v1/agents/a1/transcript'), 'Leek soup.', 'With a lemon.'),
      webChat: lines(await get('/v1/agents/a1/chat'), 'Risotto.', 'With peas.'),
      viewer: lines(await get('/v1/agents/a1/inspect/transcript'), 'Leek soup.', 'With a lemon.'),
    }),
    volumeAsItWas: () => expect(files()).toEqual(was),
    /** Copies of a conversation still in the one-shot's /tmp. */
    copies: () => readdirSync(scratch).filter((f) => f.startsWith('hatchabot-db-')),
  };
}
const ALL = { download: ['Leek soup.', 'With a lemon.'], webChat: ['Risotto.', 'With peas.'], viewer: ['Leek soup.', 'With a lemon.'] };

describe('the chat history of an agent that is not running (HB-2105)', { timeout: 60_000 }, () => {
  it('running: its history downloads and its web chat shows (the control)', async () => {
    const w = await world('killed'); // the -wal of an agent that writes
    expect(await w.history()).toEqual(ALL);
  });

  it('stopped, or asleep: all three readers show it, from a volume mounted read-only', async () => {
    const w = await world();
    await w.post('/v1/agents/a1/stop');
    expect(await w.history()).toEqual(ALL);
    expect(await contextStats(w.provider, w.store.getAgent('a1')!)).toMatchObject({ conversations: 2, liveMessages: 6 });
    w.volumeAsItWas();
  });

  it('archived: its history downloads, as its viewer shows it (it has no web chat then)', async () => {
    const w = await world();
    await w.post('/v1/agents/a1/archive');
    expect(await w.history()).toMatchObject({ download: ALL.download, viewer: ALL.viewer });
    w.volumeAsItWas();
  });

  it.each(['killed', 'wal'] as const)('killed (%s): what was said last, which is only in the -wal, is there too; no copy of it stays behind', async (left) => {
    const w = await world(left);
    await w.post('/v1/agents/a1/stop');
    expect(await w.history()).toEqual(ALL);
    expect(await contextStats(w.provider, w.store.getAgent('a1')!)).toMatchObject({ conversations: 2, liveMessages: 6 });
    w.volumeAsItWas();
    expect(w.copies()).toEqual([]);
  });

  it('no room for the copy: it says so, rather than show a history without its last lines', async () => {
    const w = await world('wal');
    await w.post('/v1/agents/a1/stop');
    w.machine.js = 'const fs = require("fs"), was = fs.statfsSync; fs.statfsSync = (...a) => ({ ...was(...a), bavail: 1 });';
    const r = await w.get('/v1/agents/a1/transcript');
    expect(r).toMatchObject({ code: 502, body: expect.stringMatching(/the disk there has no room for one \(\d+ MB\)/) });
    expect((await w.get('/v1/agents/a1/chat')).code).toBe(502);
    expect(w.copies()).toEqual([]);
  });

  it('a damaged database: the words say what is wrong with it, and nothing of node\'s own warnings', async () => {
    const w = await world();
    await w.post('/v1/agents/a1/stop');
    writeFileSync(w.file, 'not a database, by a disk that failed');
    const r = await w.get('/v1/agents/a1/transcript');
    expect(r).toMatchObject({ code: 502, body: expect.stringContaining('the agent database: file is not a database') });
    expect(r.body).not.toMatch(/ExperimentalWarning|ERR_SQLITE|trace-warnings/);
  });
});
