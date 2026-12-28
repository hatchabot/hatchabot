import { describe, expect, it, beforeAll, vi } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  AdoptError,
  findExistingBot,
  inspectWorkspace,
  botPollState,
  packWorkspace,
} from '../src/orchestrator/transfer/adopt.js';
import { quietOperations } from './helpers/quietOperations.js';

let ws: string;
beforeAll(() => {
  ws = mkdtempSync(join(tmpdir(), 'acl-ws-'));
  // A realistic hand-built OpenClaw workspace: far more than three files.
  for (const f of ['SOUL.md', 'AGENTS.md', 'MEMORY.md', 'IDENTITY.md', 'USER.md', 'TOOLS.md', 'INVESTING_RULES.md']) {
    writeFileSync(join(ws, f), `# ${f}\ncontent\n`);
  }
  writeFileSync(join(ws, 'openclaw-agent.sqlite'), 'x'.repeat(5000));
  writeFileSync(join(ws, 'auth-profiles.json'), '{"secret":"do-not-copy"}');
  mkdirSync(join(ws, '.git'), { recursive: true });
  writeFileSync(join(ws, '.git', 'HEAD'), 'ref: refs/heads/main');
  mkdirSync(join(ws, 'memory'), { recursive: true });
  writeFileSync(join(ws, 'memory', '2026-06-14.md'), '# day one\n');
  mkdirSync(join(ws, 'projects'), { recursive: true });
  writeFileSync(join(ws, 'projects', 'spec.md'), '# spec\n');
  mkdirSync(join(ws, 'nested'), { recursive: true });
  writeFileSync(join(ws, 'nested', 'auth-profiles.json'), '{"secret":"nope"}');
  // The real thing: a 1.2 GB venv and a node_modules sat next to the notes.
  mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(ws, 'node_modules', 'pkg', 'index.js'), 'module.exports=1');
  mkdirSync(join(ws, 'venv', 'bin'), { recursive: true });
  writeFileSync(join(ws, 'venv', 'bin', 'python'), 'binary');
});

describe('inspectWorkspace', () => {
  it('reports every file, not just the three Hatchabot seeds', () => {
    const p = inspectWorkspace(ws);
    expect(p.markdownFiles).toContain('INVESTING_RULES.md');
    expect(p.markdownFiles).toContain('IDENTITY.md');
    expect(p.bytes).toBeGreaterThan(0);
  });

  it('counts subdirectories, because that is what gets copied', () => {
    // A real workspace keeps daily notes in memory/ and work in projects/.
    // Counting only the top level understated garden-advisor as 8 files when
    // the copy actually moved 17.
    const p = inspectWorkspace(ws);
    expect(p.files).toContain('memory/2026-06-14.md');
    expect(p.files).toContain('projects/spec.md');
    expect(p.markdownFiles.length).toBe(9);
  });

  it('skips build artifacts and says which, rather than silently dropping them', () => {
    const p = inspectWorkspace(ws);
    expect(p.files.some((f) => f.includes('node_modules'))).toBe(false);
    expect(p.files.some((f) => f.includes('venv/'))).toBe(false);
    expect(p.skipped).toContain('node_modules');
    expect(p.skipped).toContain('venv');
  });

  it('refuses a workspace whose real content is too big to own a copy of', () => {
    const big = mkdtempSync(join(tmpdir(), 'acl-big-'));
    writeFileSync(join(big, 'SOUL.md'), '# soul');
    mkdirSync(join(big, 'data'), { recursive: true });
    for (let i = 0; i < 40; i++) writeFileSync(join(big, 'data', `f${i}.bin`), Buffer.alloc(20 * 1024 * 1024));
    expect(() => inspectWorkspace(big)).toThrow(/too big|share it as a folder/);
  }, 30_000);   // 800 MB written: CI's loaded runner took 5.5 s (HB-0695)

  it('refuses a flat folder of more than 20,000 files, not only a nested one (#112)', () => {
    const flat = mkdtempSync(join(tmpdir(), 'acl-flat-'));
    writeFileSync(join(flat, 'SOUL.md'), '# soul');
    for (let i = 0; i < 20_000; i++) writeFileSync(join(flat, `n${i}.md`), '');
    expect(() => inspectWorkspace(flat)).toThrow(/over 20000 files/);
    rmSync(flat, { recursive: true, force: true });
  }, 30_000);   // 20,000 files written: CI's loaded runner took 5.8 s

  it('excludes credentials at any depth, not just the top level', () => {
    const p = inspectWorkspace(ws);
    expect(p.files.some((f) => f.includes('auth-profiles.json'))).toBe(false);
    expect(p.files.some((f) => f.startsWith('.git/'))).toBe(false);
  });

  it('excludes session databases and credentials', () => {
    const p = inspectWorkspace(ws);
    expect(p.files).not.toContain('openclaw-agent.sqlite');
    expect(p.files).not.toContain('auth-profiles.json');
  });

  it('refuses a folder with no markdown — that is not a workspace', () => {
    const empty = mkdtempSync(join(tmpdir(), 'acl-empty-'));
    writeFileSync(join(empty, 'notes.txt'), 'hi');
    expect(() => inspectWorkspace(empty)).toThrow(AdoptError);
  });

  it('refuses a missing folder and a credential directory', () => {
    expect(() => inspectWorkspace('/definitely/not/here')).toThrow(AdoptError);
    expect(() => inspectWorkspace(join(homedir(), '.ssh'))).toThrow(AdoptError);
  });
});

describe('packWorkspace', () => {
  it('produces a tarball carrying the markdown but not the excluded files', async () => {
    const tar = await packWorkspace(inspectWorkspace(ws));
    expect(tar.length).toBeGreaterThan(0);
    const listing = execFileSync('tar', ['tz'], { input: tar, encoding: 'utf8' });
    expect(listing).toContain('SOUL.md');
    expect(listing).toContain('INVESTING_RULES.md');
    expect(listing).not.toContain('openclaw-agent.sqlite');
    expect(listing).not.toContain('auth-profiles.json');
  });

  it('copies what the preview showed and nothing else: links are named in it and left out (2026-10-10)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acl-links-'));
    writeFileSync(join(dir, 'SOUL.md'), '# soul');
    mkdirSync(join(dir, 'notes'));
    writeFileSync(join(dir, 'notes', 'day.md'), '# day');
    symlinkSync('/etc/hostname', join(dir, 'outside.md'));
    symlinkSync('notes', join(dir, 'notes-link'));
    symlinkSync('SOUL.md', join(dir, 'notes', 'soul-again.md'));
    writeFileSync(join(dir, '-rf'), 'a name that looks like an option');
    const p = inspectWorkspace(dir);
    expect(p.files.sort()).toEqual(['-rf', 'SOUL.md', 'notes/day.md']);
    expect(p.links.sort()).toEqual(['notes-link -> notes', 'notes/soul-again.md -> SOUL.md', 'outside.md -> /etc/hostname']);
    const listing = execFileSync('tar', ['tz'], { input: await packWorkspace(p), encoding: 'utf8' })
      .split('\n').filter(Boolean).map((l) => l.replace(/^\.\//, '')).sort();
    expect(listing).toEqual(p.files.sort());
  });
});

describe('packWorkspace and a folder that changes after the preview (review 2026-10-22, B14)', () => {
  const setUp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'acl-swap-'));
    const outside = mkdtempSync(join(tmpdir(), 'acl-outside-'));
    writeFileSync(join(dir, 'SOUL.md'), '# soul');
    mkdirSync(join(dir, 'memory'));
    writeFileSync(join(dir, 'memory', 'note.md'), '# note');
    writeFileSync(join(outside, 'note.md'), 'not the workspace');
    writeFileSync(join(outside, 'SOUL.md'), 'not the workspace');
    return { dir, outside, p: inspectWorkspace(dir) };
  };
  it('a file swapped for a link is refused, not packed as the link', async () => {
    const { dir, outside, p } = setUp();
    rmSync(join(dir, 'SOUL.md')); symlinkSync(join(outside, 'SOUL.md'), join(dir, 'SOUL.md'));
    await expect(packWorkspace(p)).rejects.toThrow(/SOUL\.md .* changed while it was being copied/);
  });
  it('a folder swapped for a link is refused, so no file from outside travels under a listed name', async () => {
    const { dir, outside, p } = setUp();
    rmSync(join(dir, 'memory'), { recursive: true }); symlinkSync(outside, join(dir, 'memory'));
    await expect(packWorkspace(p)).rejects.toThrow(/memory\/note\.md .* changed/);
  });
});

describe('reusing the bot a workspace already owns', () => {
  const cfgFor = (dir: string) => {
    const p = join(mkdtempSync(join(tmpdir(), 'acl-cfg-')), 'openclaw.json');
    writeFileSync(p, JSON.stringify({
      agents: { list: [
        { id: 'main' },
        { id: 'garden-advisor', workspace: dir, agentDir: dir + '/agent' },
      ] },
      bindings: [
        { type: 'route', agentId: 'other', match: { channel: 'telegram', accountId: 'OtherBot' } },
        { type: 'route', agentId: 'garden-advisor', match: { channel: 'telegram', accountId: 'GardenAdvisorBot' } },
      ],
      channels: { telegram: { accounts: {
        OtherBot: { botToken: 'nope' },
        GardenAdvisorBot: { botToken: '123:secret', allowFrom: ['10001', 10002, 'bogus'] },
      } } },
    }));
    return p;
  };

  it('resolves workspace -> agent -> binding -> token', () => {
    const found = findExistingBot(ws, cfgFor(ws));
    expect(found?.accountId).toBe('GardenAdvisorBot');
    expect(found?.botToken).toBe('123:secret');
    expect(found?.sourceAgentId).toBe('garden-advisor');
  });

  it('carries only well-formed Telegram ids, so the owner skips pairing', () => {
    // The whole point: adopting used to make you approve yourself.
    // One written as a number, which OpenClaw takes too, as text: the new agent was refused over it (HB-2142).
    expect(findExistingBot(ws, cfgFor(ws))?.allowFrom).toEqual(['10001', '10002']);
  });

  it('returns nothing for a workspace with no bot, rather than throwing', () => {
    const other = mkdtempSync(join(tmpdir(), 'acl-nobot-'));
    expect(findExistingBot(other, cfgFor(ws))).toBeUndefined();
    expect(findExistingBot(ws, '/no/such/config.json')).toBeUndefined();
  });

  it('confirms a conflict but never reports one clear', async () => {
    const conflict = async () => new Response(JSON.stringify({ ok: false, error_code: 409 }), { status: 409 });
    expect(await botPollState('t', conflict as unknown as typeof fetch)).toBe('busy');
    // 'quiet', deliberately not 'free': a poller resting between long-polls
    // answers ok:true exactly like an unused bot, so this can never clear one.
    const quiet = async () => new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    expect(await botPollState('t', quiet as unknown as typeof fetch)).toBe('quiet');
    // Unreachable Telegram must never read as "free" — that would green-light
    // the one thing this check exists to prevent.
    const down = async () => { throw new Error('offline'); };
    expect(await botPollState('t', down as unknown as typeof fetch)).toBe('unknown');
  });

  it('reports whether the source instance would still poll the bot', () => {
    // The deterministic signal the refusal actually turns on.
    const dir = mkdtempSync(join(tmpdir(), 'acl-en-'));
    writeFileSync(join(dir, 'SOUL.md'), '# s');
    const mk = (enabled?: boolean) => {
      const p = join(mkdtempSync(join(tmpdir(), 'acl-c-')), 'openclaw.json');
      writeFileSync(p, JSON.stringify({
        agents: { list: [{ id: 'a', workspace: dir }] },
        bindings: [{ agentId: 'a', match: { channel: 'telegram', accountId: 'B' } }],
        channels: { telegram: { accounts: { B: { botToken: 't', ...(enabled === undefined ? {} : { enabled }) } } } },
      }));
      return p;
    };
    expect(findExistingBot(dir, mk(true))?.enabledInSource).toBe(true);
    expect(findExistingBot(dir, mk(false))?.enabledInSource).toBe(false);
    // Absent means on, matching how OpenClaw reads it.
    expect(findExistingBot(dir, mk())?.enabledInSource).toBe(true);
    expect(findExistingBot(dir, mk())?.channelOffInSource).toBe(false);
    // Telegram off for the whole instance is said beside the account's own switch, not in its place (HB-1031).
    const off = join(mkdtempSync(join(tmpdir(), 'acl-c-')), 'openclaw.json');
    writeFileSync(off, JSON.stringify({
      agents: { list: [{ id: 'a', workspace: dir }] },
      bindings: [{ agentId: 'a', match: { channel: 'telegram', accountId: 'B' } }],
      channels: { telegram: { enabled: false, accounts: { B: { botToken: 't' } } } },
    }));
    expect(findExistingBot(dir, off)).toMatchObject({ enabledInSource: true, channelOffInSource: true });
  });
});

describe('applyWorkspace', () => {
  async function agentWorld(state: 'RUNNING' | 'STOPPED' | 'REBUILDING' = 'RUNNING') {
    const { default: Database } = await import('better-sqlite3');
    const { Store } = await import('../src/store/store.js');
    const { MockProvider } = await import('../src/providers/mockProvider.js');
    const store = new Store(new Database(':memory:'));
    const provider = new MockProvider();
    const { runtimeRef } = await provider.provision({
      agentId: 'a1', slug: 'kitchen',
      workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } },
      env: {},
    });
    store.insertAgent({
      id: 'a1', ownerId: 'o', name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING',
      aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: true,
      createdAt: 'now', updatedAt: 'now',
    });
    store.setAgentRuntimeRef('a1', runtimeRef);
    store.setAgentState('a1', 'RUNNING');
    if (state !== 'RUNNING') {
      await provider.stop(runtimeRef);
      if (state === 'STOPPED') store.setAgentState('a1', 'STOPPED');
      if (state === 'REBUILDING') store.setAgentState('a1', 'REBUILDING');
    } else {
      await provider.start(runtimeRef);
    }
    // What follows a start: handed the agent it brings back up (HB-1756).
    const deps = { store, operations: quietOperations(store), provider, secrets: {} as any, channel: {} as any, afterStart: vi.fn() };
    return { store, provider, runtimeRef, deps };
  }

  it('copies the workspace in and brings a running agent back up', async () => {
    const { applyWorkspace } = await import('../src/orchestrator/transfer/adopt.js');
    const w = await agentWorld('RUNNING');
    const res = await applyWorkspace(w.deps as any, 'a1', ws);
    expect(res.files).toBeGreaterThan(0);
    expect(w.provider.workspaceStore.has(`${w.runtimeRef}:kitchen`)).toBe(true);
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
    expect(w.deps.afterStart).toHaveBeenCalledWith('a1');
  });

  for (const phase of ['running', 'unknown', 'refused'] as const) {
    it(`does not replace workspace files when stopping is unconfirmed (${phase})`, async () => {
      const { applyWorkspace } = await import('../src/orchestrator/transfer/adopt.js');
      const w = await agentWorld();
      w.provider.stop = async () => {};
      if (phase === 'unknown') w.provider.status = async () => ({ phase: 'unknown' });
      if (phase === 'refused') w.provider.status = async () => { throw new Error('fixture status unavailable'); };
      await expect(applyWorkspace(w.deps as any, 'a1', ws)).rejects.toThrow(/confirm.*stopped/);
      expect(w.provider.workspaceStore.has(`${w.runtimeRef}:kitchen`)).toBe(false);
      expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
    });
  }

  it('a stored STOPPED label cannot authorize copying over a runtime that is still running', async () => {
    const { applyWorkspace } = await import('../src/orchestrator/transfer/adopt.js');
    const w = await agentWorld('STOPPED');
    await w.provider.start(w.runtimeRef);
    w.provider.stop = async () => {};
    await expect(applyWorkspace(w.deps as any, 'a1', ws)).rejects.toThrow(/confirm.*stopped/);
    expect(w.provider.workspaceStore.has(`${w.runtimeRef}:kitchen`)).toBe(false);
    expect((await w.provider.status(w.runtimeRef)).phase).toBe('running');
  });

  it('a lost stop reply proceeds only once the runtime is confirmed down', async () => {
    const { applyWorkspace } = await import('../src/orchestrator/transfer/adopt.js');
    const w = await agentWorld();
    const stop = w.provider.stop.bind(w.provider);
    w.provider.stop = async (ref) => { await stop(ref); throw new Error('fixture stop reply lost'); };
    await applyWorkspace(w.deps as any, 'a1', ws);
    expect(w.provider.workspaceStore.has(`${w.runtimeRef}:kitchen`)).toBe(true);
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('refuses an agent that is mid-rebuild — the runtime is not a stable target', async () => {
    const { applyWorkspace } = await import('../src/orchestrator/transfer/adopt.js');
    const w = await agentWorld('REBUILDING');
    await expect(applyWorkspace(w.deps as any, 'a1', ws)).rejects.toThrow(/REBUILDING/);
  });

  it('leaves the agent STOPPED with a clear message when the copy tears partway', async () => {
    const { applyWorkspace } = await import('../src/orchestrator/transfer/adopt.js');
    const w = await agentWorld('RUNNING');
    // The extract is not atomic: a mid-copy failure may leave an arbitrary
    // prefix of the archive over the old files. Booting that half-truth is
    // worse than staying down.
    w.provider.importWorkspace = async () => { throw new Error('broken pipe'); };
    await expect(applyWorkspace(w.deps as any, 'a1', ws)).rejects.toThrow(/left stopped/);
    expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
  });
});

// Night review, 2026-09-27: regressions for the fixes made that night.

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('Telegram probes never confirm the queue', () => {
  it('the poll probe sends no offset (a negative one forgets every earlier update)', async () => {
    const urls: string[] = [];
    const f = (async (u: any) => { urls.push(String(u)); return new Response('{"ok":true,"result":[]}'); }) as unknown as typeof fetch;
    expect(await botPollState('123:fake', f)).toBe('quiet');
    expect(urls[0]).not.toMatch(/offset=/);
  });
  it('no source file asks getUpdates with a negative offset', () => {
    for (const file of sources('src')) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/getUpdates\?[^'"`]*offset=-/);
    }
  });
});
