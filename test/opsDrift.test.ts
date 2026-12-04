import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store/store.js';
import { checkOpsDrift, clearOpsDrift, LOCKDOWN_READ, lockdownProblem, opsDriftOf } from '../src/ops/opsDrift.js';
import { OPS_TOOLS_ALLOW, OPS_TOOLS_DENY } from '../src/openclaw/configWriter.js';

const good = { allow: [...OPS_TOOLS_ALLOW], deny: [...OPS_TOOLS_DENY] };
const servers = { hatchabot: { url: 'http://x/mcp' } };

describe('lockdownProblem', () => {
  it('passes the config Hatchabot writes', () => expect(lockdownProblem(good, servers)).toBeUndefined());
  it('catches each way of loosening it', () => {
    expect(lockdownProblem({ ...good, allow: [...good.allow, 'exec'] }, servers)).toMatch(/extra tools.*exec/);
    expect(lockdownProblem({ ...good, deny: good.deny.filter((d) => d !== 'group:runtime') }, servers)).toMatch(/no longer denied.*group:runtime/);
    expect(lockdownProblem({ deny: good.deny }, servers)).toMatch(/allow-list was removed/);
    expect(lockdownProblem({ ...good, elevated: { enabled: true } }, servers)).toMatch(/elevated/);
    expect(lockdownProblem(good, { ...servers, other: {} })).toMatch(/other tool servers.*other/);
  });
});

describe('checkOpsDrift', () => {
  it('suspends the key on drift, never on a hiccup, and a rebuild clears it', async () => {
    const store = new Store(new Database(':memory:'));
    store.insertAgent({ id: 'm1', ownerId: 'o', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', runtimeRef: 'r', ops: true, aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    store.setOpsToken('m1', 'o', 'key');
    let tools: { code: number; stdout: string } = { code: 1, stdout: '' };
    const providerFor = () => ({ exec: async (_r: string, argv: string[]) => (argv[2] === 'tools' ? tools : { code: 0, stdout: JSON.stringify(servers) }) }) as any;
    await checkOpsDrift({ store, providerFor });
    expect(store.opsAgentForToken('key')?.id).toBe('m1'); // exec failed: no judgement
    tools = { code: 0, stdout: `some banner\n${JSON.stringify(good)}` };
    await checkOpsDrift({ store, providerFor });
    expect(opsDriftOf('m1')).toBeUndefined();
    tools = { code: 0, stdout: JSON.stringify({ ...good, allow: [...good.allow, 'exec'] }) };
    await checkOpsDrift({ store, providerFor });
    expect(opsDriftOf('m1')).toMatch(/exec/);
    expect(store.opsAgentForToken('key')).toBeUndefined();
    clearOpsDrift('m1');
    expect(opsDriftOf('m1')).toBeUndefined();
  });
});

describe('a lockdown check that a rebuild overtakes (HB-0915)', () => {
  it('a result read from the retired config does not revoke the key the rebuild minted', async () => {
    const store = new Store(new Database(':memory:'));
    store.insertAgent({ id: 'm4', ownerId: 'o', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', runtimeRef: 'r', ops: true, aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    store.setOpsToken('m4', 'o', 'old-key');
    // The check reads a loosened config, and its answer waits while the rebuild finishes.
    let answer!: (v: { code: number; stdout: string }) => void;
    const providerFor = () => ({ execShell: () => new Promise((r) => { answer = r; }) }) as any;
    const check = checkOpsDrift({ store, providerFor });
    await new Promise((r) => setImmediate(r));
    // What the rebuild does (runtimeSpec.ts buildRuntimeSpec): a new key, the lockdown written again.
    store.setOpsToken('m4', 'o', 'new-key');
    clearOpsDrift('m4');
    answer({ code: 0, stdout: JSON.stringify({ tools: { ...good, allow: [...good.allow, 'exec'] }, mcp: servers }) });
    await check;
    expect(store.opsAgentForToken('new-key')?.id).toBe('m4');
    expect(opsDriftOf('m4')).toBeUndefined();
    // The next check reads the new config: a drift found there revokes the new key.
    const drifted = () => ({ execShell: async () => ({ code: 0, stdout: JSON.stringify({ tools: { ...good, allow: [...good.allow, 'exec'] }, mcp: servers }) }) }) as any;
    await checkOpsDrift({ store, providerFor: drifted });
    expect(store.opsAgentForToken('new-key')).toBeUndefined();
    expect(opsDriftOf('m4')).toMatch(/exec/);
    clearOpsDrift('m4');
  });
});

describe('a lockdown key revocation that failed (HB-0916)', () => {
  it('is tried again at the next check, and the drift is said only once the key is gone', async () => {
    const db = new Database(':memory:');
    const store = new Store(db);
    store.insertAgent({ id: 'm3', ownerId: 'o', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', runtimeRef: 'r', ops: true, aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    store.setOpsToken('m3', 'o', 'key3');
    // The first revocation's write fails (a busy database, say); every later one works.
    const prepare = db.prepare.bind(db);
    let failures = 1;
    (db as any).prepare = (sql: string) => {
      if (failures > 0 && /DELETE FROM ops_tokens/.test(sql)) { failures--; throw new Error('database is locked (made up)'); }
      return prepare(sql);
    };
    const providerFor = () => ({ execShell: async () => ({ code: 0, stdout: JSON.stringify({ tools: { ...good, allow: [...good.allow, 'exec'] }, mcp: servers }) }) }) as any;
    const logged: string[] = [];
    await checkOpsDrift({ store, providerFor, log: (e) => logged.push(e) });
    expect(store.opsAgentForToken('key3')?.id).toBe('m3');
    expect(opsDriftOf('m3')).toBeUndefined();
    expect(logged).toEqual(['ops.lockdown_revoke_failed']);
    await checkOpsDrift({ store, providerFor, log: (e) => logged.push(e) });
    expect(store.opsAgentForToken('key3')).toBeUndefined();
    expect(opsDriftOf('m3')).toMatch(/exec/);
    await checkOpsDrift({ store, providerFor, log: (e) => logged.push(e) });
    expect(logged).toEqual(['ops.lockdown_revoke_failed', 'ops.lockdown_drift']);
    clearOpsDrift('m3');
  });
});

describe('the lockdown read from the config file (HB-0058)', () => {
  const store = () => {
    const st = new Store(new Database(':memory:'));
    st.insertAgent({ id: 'm2', ownerId: 'o', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', runtimeRef: 'r', ops: true, aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    st.setOpsToken('m2', 'o', 'key2');
    return st;
  };
  // The script itself, on a config file in a temp dir.
  const read = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-lockdown-'));
    writeFileSync(join(dir, 'openclaw.json'), text);
    return spawnSync('bash', ['-c', LOCKDOWN_READ], { env: { PATH: process.env.PATH, OPENCLAW_CONFIG_PATH: join(dir, 'openclaw.json') }, encoding: 'utf8' }).stdout;
  };

  it('settles a plain JSON config with no CLI start; anything else goes to the CLI', () => {
    expect(JSON.parse(read(JSON.stringify({ tools: good, mcp: { servers } })))).toEqual({ tools: good, mcp: servers });
    expect(read(JSON.stringify({ tools: good, $include: './more.json' }))).toBe('cli');
    expect(read(JSON.stringify({ tools: { ...good, allow: ['${EXTRA}'] } }))).toBe('cli');
    expect(read('{ tools: { allow: [] }, // json5\n }')).toBe('cli');
    expect(read('[]')).toBe('cli');
  });

  it('a config read whole with no tools block is drift, not a hiccup (HB-0242)', async () => {
    expect(JSON.parse(read(JSON.stringify({ agents: {} })))).toEqual({ tools: null, mcp: {} });
    expect(lockdownProblem(null, {})).toBe('its whole tools block was removed');
    const asked: string[][] = [];
    const providerFor = () => ({
      execShell: async () => ({ code: 0, stdout: read(JSON.stringify({ agents: {}, mcp: { servers } })) }),
      exec: async (_r: string, argv: string[]) => { asked.push(argv); return { code: 1, stdout: '' }; },
    }) as any;
    const st = store();
    await checkOpsDrift({ store: st, providerFor });
    expect(asked).toEqual([]);
    expect(opsDriftOf('m2')).toBe('its whole tools block was removed');
    expect(st.opsAgentForToken('key2')).toBeUndefined();
    clearOpsDrift('m2');
  });

  it('judges from the file when it can, and asks the CLI when the file says so', async () => {
    const asked: string[][] = [];
    let file = { code: 0, stdout: JSON.stringify({ tools: { ...good, allow: [...good.allow, 'exec'] }, mcp: servers }) };
    const providerFor = () => ({
      execShell: async () => file,
      exec: async (_r: string, argv: string[]) => { asked.push(argv); return argv[2] === 'tools' ? { code: 0, stdout: JSON.stringify(good) } : { code: 0, stdout: JSON.stringify(servers) }; },
    }) as any;
    const s1 = store();
    await checkOpsDrift({ store: s1, providerFor });
    expect(asked).toEqual([]);
    expect(opsDriftOf('m2')).toMatch(/exec/);
    clearOpsDrift('m2');
    file = { code: 0, stdout: 'cli' };
    const s2 = store();
    await checkOpsDrift({ store: s2, providerFor });
    expect(asked.map((a) => a[2])).toEqual(['tools', 'mcp.servers']);
    expect(opsDriftOf('m2')).toBeUndefined();
    expect(s2.opsAgentForToken('key2')?.id).toBe('m2');
  });
});
