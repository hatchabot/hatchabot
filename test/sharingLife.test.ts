import { onShell } from './helpers/modelCommands.js';
import { findShellOperation } from '../src/providers/mockShellOperations.js';
/**
 * Promises about sharing and an agent's life, held to what enforces them
 * (review, 2026-09-30): a shared copy says what it mentions about people; a
 * clone carries the daily notes and USER.md; "Saved to memory" means its
 * memory files changed; health says when the AI source last answered; a
 * sleeper wakes on a message whose update id sits below its bedtime mark.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureShell } from './helpers/scriptEnv.js';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, constants, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { personalSummary, scanPersonalData } from '../src/domain/personalData.js';
import { readCloneMemory, scanTemplate, stripManagedSections, type TemplateManifest } from '../src/orchestrator/transfer/template.js';
import { aiSourceHealth } from '../src/orchestrator/health/health.js';
import { readCoreFile, workspacePath } from '../src/orchestrator/files/snapshots.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import { makeWorld, seedRunningAgent, as, OWNER } from './support/world.js';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { createAgentRecord, runProvisionSteps } from '../src/orchestrator/provisioning/setup.js';
import { memoryFingerprint } from '../src/orchestrator/memory/checkpoint.js';
import type { ChannelProvisioner } from '../src/channels/channel.js';
import { MemSecrets } from './helpers/memSecrets.js';

afterEach(() => vi.restoreAllMocks());

// Key-shaped values are assembled here, never written out whole: the commit
// hooks scan for real-looking tokens.
const fakeKey = () => ['sk', 'ant', 'x'.repeat(20)].join('-');

describe('what a shared copy mentions', () => {
  it('counts distinct email addresses, phone numbers and keys, and says where each first appears', () => {
    const s = scanPersonalData([
      { where: 'AGENTS.md', text: '# Notes\nBoard: ann@example.com, bob@example.com\nAnn again: ANN@example.com\nCall 416-555-0123 or (416) 555-0199\n' },
      { where: 'Scheduled task “Digest”', text: `Mail the digest to carol@example.org using ${fakeKey()}` },
    ]);
    expect(s).toMatchObject({ emails: 3, phones: 2, tokens: 1, more: 0 });
    expect(s.hits[0]).toEqual({ where: 'AGENTS.md', line: 2, kind: 'email', sample: 'ann@example.com' });
    expect(s.hits.find((h) => h.kind === 'phone')).toMatchObject({ line: 4, sample: '416-555-0123' });
    const key = s.hits.find((h) => h.kind === 'token')!;
    expect(key.where).toBe('Scheduled task “Digest”');
    expect(key.sample).toBe('sk-a…'); // never the key itself
    expect(personalSummary(s)).toBe('3 email addresses, 2 phone numbers and 1 thing that looks like a password or key');
  });

  it("a Telegram bot's token counts inside its own web address too (HB-2166)", () => {
    // Put together here, so that nothing in this file has its shape.
    const made = (digits: number) => ['4'.repeat(digits), `AA${'made-up'.repeat(5)}`].join(':'), token = made(9);
    const s = scanPersonalData([{ where: 'TOOLS.md', text: `curl https://api.telegram.org/bot${token}/getMe` }]);
    expect(s).toMatchObject({ tokens: 1, emails: 0, phones: 0 });
    expect(s.hits).toEqual([{ where: 'TOOLS.md', line: 1, kind: 'token', sample: '4444…' }]);
  });

  it('leaves out what only looks like one: SSH remotes, dates, bare ids, versions', () => {
    const s = scanPersonalData([{ where: 'AGENTS.md', text: 'repo git@github.com:owner/repo.git\non 2026-09-30 12:00\nuser 1234567890\nOpenClaw 2026.9.6\ncron 0 8 * * 1-5' }]);
    expect(s).toMatchObject({ emails: 0, phones: 0, tokens: 0 });
    expect(personalSummary(s)).toBe('');
  });

  it('a number too short or too long to be a phone is not counted as one', () => {
    const s = scanPersonalData([{ where: 'TOOLS.md', text: 'offset +1 23 456\nserial +123 4567 8901 2345 6789' }]);
    expect(s).toMatchObject({ phones: 0, hits: [] });
  });

  it('counts an international number once, however it is written', () => {
    const s = scanPersonalData([{ where: 'MEMORY.md', text: '+44 20 7946 0958\n+1 416 555 0123\n416.555.0123' }]);
    expect(s.phones).toBe(2);
  });

  it('caps the list and counts the rest', () => {
    const text = Array.from({ length: 45 }, (_, i) => `p${i}@example.com`).join('\n');
    const s = scanPersonalData([{ where: 'AGENTS.md', text }]);
    expect(s.emails).toBe(45);
    expect(s.hits).toHaveLength(40);
    expect(s.more).toBe(5);
  });

  it('scans every part of a template that can name someone', () => {
    const m: TemplateManifest = {
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'HOA', persona: 'Helps dave@example.com' },
      files: { 'AGENTS.md': 'x\neve@example.com', 'SOUL.md': '' },
      ai: { vendor: 'anthropic' },
      dataNeeds: [{ kind: 'git', access: 'ro', mountName: 'docs', repoUrl: 'https://someone:hunter2hunter2@example.com/r.git' }],
      envNeeds: [],
      parameters: [{ key: 'contact', label: 'Contact', required: false, type: 'text', target: 'agents', default: 'frank@example.com' }],
      schedules: [{ name: 'Digest', message: 'Send to gina@example.com', cron: '0 8 * * *' }],
    };
    const s = scanTemplate(m);
    expect(s.emails).toBe(4);
    expect(s.tokens).toBe(1); // the credentials in the repo address
    expect(s.hits.map((h) => h.where)).toEqual(expect.arrayContaining(['AGENTS.md', 'Description', 'Scheduled task “Digest”', 'Setup field “Contact”', 'Data source “docs”']));
  });

  it("scans the agent's name, which travels in the file too (HB-0291)", () => {
    const m: TemplateManifest = {
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'pantry@example.org', persona: '' }, files: {}, ai: { vendor: 'anthropic' },
      dataNeeds: [], envNeeds: [], parameters: [],
    };
    const s = scanTemplate(m);
    expect(s.emails).toBe(1);
    expect(s.hits[0]).toMatchObject({ where: 'Name', kind: 'email' });
  });

  it('strips the pre-rename install notes heading too', () => {
    const md = '# A\n\nmine\n\n## Installing tools (managed by AgentClaw)\nhost notes\n\n## Mine too\nkeep\n';
    const out = stripManagedSections(md);
    expect(out).not.toContain('managed by AgentClaw');
    expect(out).not.toContain('host notes');
    expect(out).toContain('## Mine too');
  });

  it('the download carries the scan, and the scan route answers without making a file', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    // Every file the export reads says the same thing here.
    w.provider.execResponses.set('sh', { code: 0, stdout: 'Owner: owner@example.com\nCall 416-555-0123\n', stderr: '' });
    const res = await w.f.inject({ method: 'GET', url: '/v1/agents/a1/export?excludeMemory=1', headers: as() });
    expect(res.statusCode).toBe(200);
    const p = JSON.parse(decodeURIComponent(String(res.headers['x-hatchabot-personal'])));
    expect(p).toMatchObject({ emails: 1, phones: 1, tokens: 0 });
    expect(p.edited).toEqual([]); // HB-0117: no setup layer, nothing left out
    expect(p.hits[0]).toMatchObject({ kind: 'email', sample: 'owner@example.com' });
    expect(JSON.parse(gunzipSync(res.rawPayload).toString('utf8')).format).toBe('hatchabot-template');

    const scan = await w.f.inject({ method: 'GET', url: '/v1/agents/a1/export/scan?excludeMemory=1', headers: as() });
    expect(scan.statusCode).toBe(200);
    expect(scan.json()).toMatchObject({ emails: 1, phones: 1, edited: [] }); // edited: HB-0117
    expect((await w.f.inject({ method: 'GET', url: '/v1/agents/a1/export/scan', headers: as('someone-else') })).statusCode).toBe(404);
  });
});

/** A provider whose shell runs the real script against a local folder standing in for the workspace. */
function localShell(home: string, slug: string, ws = home, preload?: string): RuntimeProvider {
  const shell = fixtureShell(home, ['bash', 'node', 'base64', 'sha256sum', 'find', 'sort', 'cut', 'cat']);
  if (preload) shell.env.NODE_OPTIONS = '--require ' + JSON.stringify(preload);
  return {
    execShell: async (_ref: string, script: string) => {
      const local = script.replaceAll(workspacePath(slug, ''), ws + '/');
      try { return { code: 0, stdout: execFileSync('bash', ['-c', local], { ...shell, encoding: 'utf8', timeout: 10_000 }), stderr: '' }; }
      catch (err: any) { return { code: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') }; }
    },
  } as unknown as RuntimeProvider;
}

describe('the agent cap while a copy is being made (HB-1121)', () => {
  afterEach(() => { delete process.env.HATCHABOT_MAX_AGENTS_PER_ACCOUNT; });
  /** The copy's first credential write waits until let go: its row is made by then, and the request has not answered. */
  function holdCopyWrites(w: Awaited<ReturnType<typeof makeWorld>>) {
    let go!: () => void;
    const gate = new Promise<void>((r) => { go = r; });
    let begun!: () => void;
    const started = new Promise<void>((r) => { begun = r; });
    const put = w.secrets.put.bind(w.secrets);
    w.secrets.put = async (ref, v) => { if (ref.startsWith('agent-env/') && !ref.startsWith('agent-env/fx-')) { begun(); await gate; } return put(ref, v); };
    return { started, go };
  }
  const create = (w: Awaited<ReturnType<typeof makeWorld>>, name: string) =>
    w.f.inject({ method: 'POST', url: '/v1/agents', headers: as(), payload: { name, aiProfileId: 'p1', hostId: 'h1' } });

  const routes = ['clone', 'derive', 'template import', 'inbox accept', 'full copy import', 'restore from file'] as const;
  async function preparedCopy(via: typeof routes[number]) {
    const w = await makeWorld();
    await seedRunningAgent(w);
    await w.secrets.put('agent-env/fx-1', 'fixture-value');
    w.store.insertAgentEnv({ id: 'fx-1', agentId: 'a1', name: 'SEARCH_KEY', secretRef: 'agent-env/fx-1', createdAt: 'now' });
    // A setup field its copies answer with a credential (the write held below).
    w.store.setAgentParameters('a1', [{ key: 'api_key', label: 'Key', required: false, type: 'text', target: 'env' }]);
    const values = { api_key: 'made-up-value' };
    let into = w;
    let file: Buffer | undefined;
    if (via === 'template import' || via === 'inbox accept') {
      file = (await w.f.inject({ method: 'GET', url: '/v1/agents/a1/export?excludeMemory=1', headers: as() })).rawPayload;
      if (via === 'inbox accept') w.store.insertShare({ id: 'sh-1', fromOwner: 'user-friend', toEmail: ['owner', 'example.test'].join('@'), toOwner: OWNER, agentName: 'Kitchen', blob: file, createdAt: 'now' });
    } else if (via === 'full copy import' || via === 'restore from file') {
      file = (await w.f.inject({ method: 'GET', url: '/v1/agents/a1/backup', headers: as() })).rawPayload;
      // Restored on another install, which has one agent of its own.
      into = await makeWorld();
      await seedRunningAgent(into, { id: 'b1', name: 'Garden', slug: 'garden', accountId: 'gardenbot' });
    }
    const post = (url: string, payload: unknown, type?: string) =>
      into.f.inject({ method: 'POST', url, headers: { ...as(), ...(type ? { 'content-type': type } : {}) }, payload: payload as string });
    const copy = () => via === 'clone' ? post('/v1/agents/a1/clone', { name: 'Kitchen Copy', telegram: false })
      : via === 'derive' ? post('/v1/agents/a1/derive', { name: 'Kitchen Child', values })
      : via === 'template import' ? post('/v1/agents/import?wait=1&name=Kitchen%20Two', Buffer.concat([Buffer.from(JSON.stringify({ values }) + '\n'), file!]), 'application/vnd.hatchabot.import')
      : via === 'inbox accept' ? post('/v1/inbox/sh-1/accept', { name: 'Their Kitchen', values })
      : post(via === 'restore from file' ? '/v1/agents/restore' : '/v1/agents/import?wait=1', file!, 'application/octet-stream');
    return { into, copy };
  }

  for (const via of routes) {
    it(`${via}: refuses a member at the cap and admits the machine owner`, async () => {
      const { into, copy } = await preparedCopy(via);
      process.env.HATCHABOT_MAX_AGENTS_PER_ACCOUNT = '1';
      into.db!.prepare("UPDATE hosts SET owner_id = 'house' WHERE kind = 'local'").run();
      const refused = await copy();
      expect(refused.statusCode, refused.body).toBe(429);
      expect(refused.json().error).toContain('limit of 1 agents');
      into.db!.prepare("UPDATE hosts SET owner_id = ? WHERE kind = 'local'").run(OWNER);
      const accepted = await copy();
      expect(accepted.statusCode, accepted.body).toBe(201);
      expect(into.store.getAgent(accepted.json().id)?.ownerId).toBe(OWNER);
    });

    it(`${via}: the copy counts once while it is made, not as its row and its place both`, async () => {
      const { into, copy } = await preparedCopy(via);
      const held = holdCopyWrites(into);
      vi.spyOn(into.store, 'isMachineOwner').mockReturnValue(false);
      process.env.HATCHABOT_MAX_AGENTS_PER_ACCOUNT = '3';
      const copying = copy();
      try {
        await held.started;
        // Its first agent and the copy: two of three, so one more fits, and then no more.
        expect((await create(into, 'Second')).statusCode).toBe(202);
        expect((await create(into, 'Third')).statusCode).toBe(429);
      } finally { held.go(); }
      const done = await copying;
      expect(done.statusCode, done.body).toBe(201);
      expect(into.store.listAgents(OWNER).filter((a) => a.state !== 'DELETED')).toHaveLength(3);
    });
  }
});

describe('a clone carries the daily notes and USER.md', () => {
  let dir: string;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('reads USER.md and the text files under memory/, skipping hidden, binary and oversized ones', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-clone-mem-'));
    mkdirSync(join(dir, 'memory', '.dreams'), { recursive: true });
    mkdirSync(join(dir, 'memory', 'archive'), { recursive: true });
    writeFileSync(join(dir, 'USER.md'), '# About them\n');
    writeFileSync(join(dir, 'MEMORY.md'), '# Memory\n'); // travels with the template, not here
    writeFileSync(join(dir, 'memory', '2026-09-29.md'), 'did things\n');
    writeFileSync(join(dir, 'memory', '2026-05-02.md#append'), 'more\n');
    writeFileSync(join(dir, 'memory', 'archive', '2026-01-01.md'), 'old\n');
    writeFileSync(join(dir, 'memory', '.dreams', 'state.json'), '{}');
    writeFileSync(join(dir, 'memory', 'photo.bin'), Buffer.from([0xff, 0xfe, 0x00, 0x81]));
    writeFileSync(join(dir, 'memory', 'huge.md'), 'x'.repeat(1024 * 1024 + 1));
    const out = await readCloneMemory(localShell(dir, 'kitchen'), 'ref', 'kitchen');
    expect(out.failed).toBeUndefined();
    expect(Object.keys(out.files).sort()).toEqual(['USER.md', 'memory/2026-05-02.md#append', 'memory/2026-09-29.md', 'memory/archive/2026-01-01.md']);
    expect(out.files['memory/2026-09-29.md']).toBe('did things\n');
    expect(out.skipped.sort()).toEqual(['memory/huge.md (clone memory size limit)', 'memory/photo.bin (changed size or is not UTF-8 text)']);
  });

  it('leaves out a file that is a second name of another on the volume, and names it (HB-2069)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-clone-mem-'));
    mkdirSync(join(dir, 'memory'));
    writeFileSync(join(dir, 'draft'), 'not a note\n');
    linkSync(join(dir, 'draft'), join(dir, 'memory', 'notes.md'));
    linkSync(join(dir, 'draft'), join(dir, 'USER.md'));
    writeFileSync(join(dir, 'memory', '2026-09-29.md'), 'did things\n');
    const out = await readCloneMemory(localShell(dir, 'kitchen'), 'ref', 'kitchen');
    expect(out.files).toEqual({ 'memory/2026-09-29.md': 'did things\n' });
    expect(out.skipped.sort()).toEqual(['USER.md (a hard link: its file has another name)', 'memory/notes.md (a hard link: its file has another name)']);
  });

  it('copies a shared root alias and reports each link outside the selected files (HB-1938)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-shared-files-'));
    const w = await makeWorld();
    try {
      const id = await seedRunningAgent(w);
      const source = w.store.getAgent(id)!;
      const reader = localShell(dir, source.slug);
      const original = w.provider.execShell.bind(w.provider);
      onShell(w.provider, (ref, script, opts) => script.startsWith('node - ') || script.startsWith('node -e "$(printf %s ')
        ? reader.execShell(ref, script, opts) : original(ref, script, opts));
      writeFileSync(join(dir, 'MEMORY.md'), 'shared notes');
      writeFileSync(join(dir, 'draft'), 'unshared draft');
      symlinkSync('MEMORY.md', join(dir, 'SOUL.md'));
      symlinkSync('draft', join(dir, 'AGENTS.md'));
      mkdirSync(join(dir, 'journal'));
      writeFileSync(join(dir, 'journal', 'daily'), 'unshared daily entry');
      symlinkSync('journal', join(dir, 'memory'));
      const download = await w.f.inject({ url: '/v1/agents/' + id + '/export', headers: as() });
      expect(download.statusCode).toBe(200);
      const template = JSON.parse(gunzipSync(download.rawPayload).toString());
      expect(template.files).toEqual({ 'MEMORY.md': 'shared notes', 'SOUL.md': 'shared notes' });
      expect(template.filesNotCopied).toEqual(['AGENTS.md (link target is outside the shared files)']);
      const clone = async (name: string) => {
        const res = await w.f.inject({ method: 'POST', url: '/v1/agents/' + id + '/clone', headers: as(), payload: { name } });
        expect(res.statusCode, res.body).toBe(201);
        return { seed: w.store.getAgentSeed(res.json().id), skipped: res.json().memoryNotCopied };
      };
      const first = await clone('Garden copy');
      expect(first.skipped).toContain('memory/ (link target is outside the shared files)');
      expect(Object.values(first.seed)).not.toContain('unshared daily entry');
      rmSync(join(dir, 'memory'));
      mkdirSync(join(dir, 'memory'));
      writeFileSync(join(dir, 'memory', 'today'), 'shared daily entry');
      writeFileSync(join(dir, 'summary-draft'), 'unshared summary');
      symlinkSync('../summary-draft', join(dir, 'memory', 'summary'));
      symlinkSync('today', join(dir, 'memory', 'latest'));
      const second = await clone('Journal copy');
      expect(second.skipped).toContain('memory/summary (link target is outside the shared files)');
      expect(second.seed['memory/latest']).toBe('shared daily entry');
      expect(Object.values(second.seed)).not.toContain('unshared summary');
    } finally { await w.routes?.stop(); await w.f.close(); }
  });

  it('keeps the opened root, directory and child when their names are replaced (HB-1938)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-copy-replace-'));
    const ws = join(dir, 'workspace');
    mkdirSync(join(ws, 'memory'), { recursive: true });
    mkdirSync(join(ws, 'replacement'));
    writeFileSync(join(ws, 'SOUL.md'), 'original instruction');
    writeFileSync(join(ws, 'next-root'), 'replacement instruction');
    writeFileSync(join(ws, 'memory', 'today'), 'original note');
    writeFileSync(join(ws, 'next-note'), 'replacement note');
    writeFileSync(join(ws, 'replacement', 'today'), 'replacement directory');
    writeFileSync(join(ws, 'USER.md'), 'owner notes');
    // Replace ordinary fixture files at known points in the read. Each Node
    // process sees its own hooks. The two readers share the fixture directory.
    const preload = join(dir, 'replace.cjs');
    writeFileSync(preload, `
      const fs = require('node:fs'), ws = ${JSON.stringify(ws)};
      const stat = fs.fstatSync, entries = fs.readdirSync;
      fs.fstatSync = function(fd, ...args) {
        const result = stat.call(fs, fd, ...args), file = fs.readlinkSync('/proc/self/fd/' + fd);
        if (file === ws + '/SOUL.md' && fs.existsSync(ws + '/next-root'))
          fs.renameSync(ws + '/next-root', file);
        if (file === ws + '/previous/today' && fs.existsSync(ws + '/next-note'))
          fs.renameSync(ws + '/next-note', file);
        return result;
      };
      fs.readdirSync = function(handle, ...args) {
        const result = entries.call(fs, handle, ...args);
        if (String(handle).startsWith('/proc/self/fd/') && fs.readlinkSync(handle) === ws + '/memory') {
          fs.renameSync(ws + '/memory', ws + '/previous');
          fs.renameSync(ws + '/replacement', ws + '/memory');
        }
        return result;
      };
    `);
    const provider = localShell(dir, 'garden', ws, preload);
    const instruction = await readCoreFile(provider, 'ref', 'garden', 'SOUL.md', { onSharedLink: () => { throw new Error('ordinary file'); } });
    expect(instruction).toBe('original instruction');
    const notes = await readCloneMemory(provider, 'ref', 'garden');
    expect(notes).toEqual({ files: { 'USER.md': 'owner notes', 'memory/today': 'original note' }, skipped: [] });
    expect(readFileSync(join(ws, 'SOUL.md'), 'utf8')).toBe('replacement instruction');
    expect(readFileSync(join(ws, 'memory', 'today'), 'utf8')).toBe('replacement directory');
    expect(readFileSync(join(ws, 'previous', 'today'), 'utf8')).toBe('replacement note');
  });

  it('refuses a missing source workspace but accepts an empty one (HB-1938)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-copy-workspace-'));
    const ws = join(dir, 'workspace');
    const provider = localShell(dir, 'garden', ws);
    await expect(readCloneMemory(provider, 'ref', 'garden')).rejects.toThrow('source workspace');
    mkdirSync(ws);
    expect(await readCloneMemory(provider, 'ref', 'garden')).toEqual({ files: {}, skipped: [] });
  });

  it.each([true, false])('clones the rendered alias only when its source workspace exists: %s (HB-1938)', async exists => {
    const w = await makeWorld();
    try {
      const id = await seedRunningAgent(w);
      w.store.setAgentParameters(id, [{ key: 'name', label: 'Name', type: 'text', required: true, target: 'soul' }]);
      w.store.setAgentParamState(id, { name: 'Garden' }, { soul: 'Hello {{name}}' });
      const original = w.provider.execShell.bind(w.provider);
      onShell(w.provider, async (ref, script, opts) => {
        if (findShellOperation(script, 'container')?.name !== 'readCloneMemory') return original(ref, script, opts);
        if (!exists) return { code: 5, stdout: '', stderr: '' };
        return { code: 0, stdout: JSON.stringify({ aliases: { 'USER.md': 'SOUL.md' } }), stderr: '' };
      });
      const res = await w.f.inject({ method: 'POST', url: '/v1/agents/' + id + '/clone', headers: as(), payload: { name: 'Garden copy' } });
      if (exists) {
        expect(res.statusCode, res.body).toBe(201);
        expect(w.store.getAgentSeed(res.json().id)).toMatchObject({ 'SOUL.md': 'Hello Garden', 'USER.md': 'Hello Garden' });
      } else {
        expect(res.statusCode, res.body).toBe(400);
        expect(res.json().error).toContain('source workspace');
        expect(w.store.listAgents(OWNER).map(a => a.name)).not.toContain('Garden copy');
      }
    } finally { await w.routes?.stop(); await w.f.close(); }
  });

  it('a note a few folders down is copied; a folder past the depth limit is listed, not left out unsaid (review 2026-10-22, A48)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-clone-mem-'));
    mkdirSync(join(dir, 'memory', 'a', 'b', 'c'), { recursive: true });
    writeFileSync(join(dir, 'memory', 'a', 'b', 'c', 'note.md'), 'deep\n');
    const deep = join(dir, 'memory', ...'abcdefgh'.split(''));
    mkdirSync(join(deep, 'i'), { recursive: true });
    writeFileSync(join(deep, 'i', 'too-deep.md'), 'x\n');
    const out = await readCloneMemory(localShell(dir, 'kitchen'), 'ref', 'kitchen');
    expect(out.files['memory/a/b/c/note.md']).toBe('deep\n');
    expect(out.skipped).toEqual(['memory/a/b/c/d/e/f/g/h/ (folder depth limit)']);
  });

  it.skipIf(process.getuid?.() === 0)('a folder or note that cannot be read is listed, not left out unsaid (HB-0295)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-clone-mem-'));
    mkdirSync(join(dir, 'memory', 'private'), { recursive: true });
    writeFileSync(join(dir, 'memory', 'private', 'note.md'), 'keep me\n');
    writeFileSync(join(dir, 'memory', 'locked.md'), 'locked\n');
    writeFileSync(join(dir, 'memory', 'open.md'), 'open\n');
    chmodSync(join(dir, 'memory', 'private'), 0);
    chmodSync(join(dir, 'memory', 'locked.md'), 0);
    try {
      const out = await readCloneMemory(localShell(dir, 'kitchen'), 'ref', 'kitchen');
      expect(out.failed).toBeUndefined();
      expect(out.files).toEqual({ 'memory/open.md': 'open\n' });
      expect(out.skipped.sort()).toEqual(['memory/locked.md (could not be read)', 'memory/private/ (could not be read)']);
    } finally {
      chmodSync(join(dir, 'memory', 'private'), 0o700);
      chmodSync(join(dir, 'memory', 'locked.md'), 0o600);
    }
  });

  it('an agent with no memory/ folder copies its USER.md and lists nothing', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-clone-mem-'));
    writeFileSync(join(dir, 'USER.md'), '# About them\n');
    expect(await readCloneMemory(localShell(dir, 'kitchen'), 'ref', 'kitchen')).toEqual({ files: { 'USER.md': '# About them\n' }, skipped: [] });
  });

  it('never seeds a name that climbs out of memory/', async () => {
    const provider = {
      execShell: async () => ({ code: 0, stderr: '', stdout: JSON.stringify({
        files: { 'USER.md': 'u', 'memory/ok.md': 'ok', 'memory/../SOUL.md': 'x', 'memory/.hidden': 'x', 'AGENTS.md': 'x', '../etc': 'x' },
        skipped: [],
      }) }),
    } as unknown as RuntimeProvider;
    const out = await readCloneMemory(provider, 'ref', 'kitchen');
    expect(Object.keys(out.files).sort()).toEqual(['USER.md', 'memory/ok.md']);
  });

  it('a failed read copies nothing and says so', async () => {
    const provider = { execShell: async () => ({ code: 1, stdout: '', stderr: 'no node' }) } as unknown as RuntimeProvider;
    expect(await readCloneMemory(provider, 'ref', 'kitchen')).toEqual({ files: {}, skipped: [], failed: true });
  });

  it('the clone route seeds them before its first build and names what stayed behind', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    const real = w.provider.execShell.bind(w.provider);
    w.provider.execShell = async (ref, script, opts) =>
      script.startsWith('node -e "$(printf %s ') && script.includes('base64 -d')
        ? { code: 0, stderr: '', stdout: JSON.stringify({ files: { 'USER.md': '# Them\n', 'memory/2026-09-29.md': 'notes\n' }, skipped: ['memory/big.pdf'] }) }
        : real(ref, script, opts);
    const res = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/clone', headers: as(), payload: { name: 'Kitchen Copy' } });
    expect(res.statusCode).toBe(201);
    expect(res.json().memoryNotCopied).toEqual(['memory/big.pdf']);
    expect(res.json().memoryCopyFailed).toBeUndefined();
    const seed = w.store.getAgentSeed(res.json().id);
    expect(seed['memory/2026-09-29.md']).toBe('notes\n');
    expect(seed['USER.md']).toBe('# Them\n');
    expect(Object.keys(seed)).toContain('MEMORY.md');
  });

  it('the clone keeps the original\'s AI source, not the default one (review, 2026-10-22)', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    w.store.insertAIProfile({ id: 'p2', ownerId: OWNER, name: 'Second key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p2', createdAt: 'now' });
    await w.secrets.put('ai/p2', 'test-key-two');
    w.store.setAgentAIProfile('a1', 'p2');
    const res = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/clone', headers: as(), payload: { name: 'Kitchen Copy' } });
    expect(res.statusCode).toBe(201);
    const clone = w.store.getAgent(res.json().id)!;
    expect(clone.aiProfileId).toBe('p2');
    expect(clone.hostId).toBe(w.store.getAgent('a1')!.hostId);
  });

  it('a credential whose value cannot be read is named in the answer, not dropped in silence (review, 2026-10-22)', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    await w.secrets.put('agent-env/fx-ok', 'fixture-value');
    w.store.insertAgentEnv({ id: 'fx-ok', agentId: 'a1', name: 'SEARCH_KEY', secretRef: 'agent-env/fx-ok', createdAt: 'now' });
    w.store.insertAgentEnv({ id: 'fx-gone', agentId: 'a1', name: 'MAIL_KEY', secretRef: 'agent-env/fx-gone', createdAt: 'now' });
    const res = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/clone', headers: as(), payload: { name: 'Kitchen Copy' } });
    expect(res.statusCode).toBe(201);
    expect(res.json().envNotCopied).toEqual(['MAIL_KEY']);
    expect(w.store.listAgentEnv(res.json().id).map((e) => e.name)).toEqual(['SEARCH_KEY']);
    expect(res.json()).not.toHaveProperty('modelNotCopied');
  });

  it('a model its AI source does not offer is named in the answer (HB-1165)', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    w.store.setAgentModel('a1', 'claude-made-up-gone');
    const res = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/clone', headers: as(), payload: { name: 'Kitchen Copy' } });
    expect(res.statusCode).toBe(201);
    expect(res.json().modelNotCopied).toBe('claude-made-up-gone');
    expect(w.store.getAgent(res.json().id)!.model).toBeUndefined();
  });

  it('its first build replaces the scaffold with them, and they are dropped once on the volume', async () => {
    const store = new Store(new Database(':memory:'));
    const secrets = new MemSecrets();
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' });
    await secrets.put('ai/p1', 'test-key');
    const provider = new MockProvider();
    const agent = createAgentRecord(store, { ownerId: 'o', name: 'Copy', aiProfileId: 'p1', hostId: 'h1' });
    store.setAgentWebOnly(agent.id, true);
    store.setAgentSeed(agent.id, { 'SOUL.md': '# Trained', 'MEMORY.md': '# M', 'USER.md': '# Them', 'memory/2026-09-29.md': 'notes' });
    const out = await runProvisionSteps({ store, secrets, provider, channel: {} as ChannelProvisioner, sleep: async () => {} } as never, agent.id);
    expect(out.agent.state).toBe('RUNNING');
    const ws = provider.lastSpec!.workspace;
    expect(ws.files['memory/2026-09-29.md']).toBe('notes');
    expect(ws.files['SOUL.md']).toBe('# Trained');
    expect([...ws.replaceScaffold!].sort()).toEqual(['AGENTS.md', 'MEMORY.md', 'SOUL.md', 'USER.md', 'memory/2026-09-29.md']);
    expect(Object.keys(store.getAgentSeed(agent.id)).sort()).toEqual(['MEMORY.md', 'SOUL.md']);
  });

  it('a plain new agent\'s "What is it for?" persona replaces OpenClaw\'s generic SOUL.md on its first build (2026-09-30)', async () => {
    const store = new Store(new Database(':memory:'));
    const secrets = new MemSecrets();
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' });
    await secrets.put('ai/p1', 'test-key');
    const provider = new MockProvider();
    const agent = createAgentRecord(store, { ownerId: 'o', name: 'Chef', aiProfileId: 'p1', hostId: 'h1', persona: 'Plans weeknight dinners for a family of four.' });
    store.setAgentWebOnly(agent.id, true);
    await runProvisionSteps({ store, secrets, provider, channel: {} as ChannelProvisioner, sleep: async () => {} } as never, agent.id);
    const ws = provider.lastSpec!.workspace;
    expect(ws.files['SOUL.md']).toContain('Plans weeknight dinners for a family of four.');
    expect(ws.replaceScaffold).toEqual(expect.arrayContaining(['SOUL.md', 'AGENTS.md']));
  });
});

describe('"Saved to memory" means its memory files changed', () => {
  let dir: string;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('the fingerprint moves when MEMORY.md or a daily note changes, and only then', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-mem-fp-'));
    mkdirSync(join(dir, 'memory'));
    writeFileSync(join(dir, 'MEMORY.md'), '# Memory\n');
    const p = localShell(dir, 'kitchen');
    const a = await memoryFingerprint(p, 'ref', 'kitchen');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await memoryFingerprint(p, 'ref', 'kitchen')).toBe(a);
    writeFileSync(join(dir, 'memory', '2026-09-30.md'), 'the plan\n');
    const b = await memoryFingerprint(p, 'ref', 'kitchen');
    expect(b).not.toBe(a);
    writeFileSync(join(dir, 'MEMORY.md'), '# Memory\n- Ann likes tea\n');
    expect(await memoryFingerprint(p, 'ref', 'kitchen')).not.toBe(b);
  });

  it('leaves a MEMORY.md that is a pipe unread, and still sees a daily note change (HB-2069)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-mem-fp-'));
    mkdirSync(join(dir, 'memory'));
    const pipe = join(dir, 'MEMORY.md');
    execFileSync('mkfifo', [pipe]);
    try {
      const p = localShell(dir, 'kitchen');
      const a = await memoryFingerprint(p, 'ref', 'kitchen');
      expect(a).toMatch(/^[0-9a-f]{64}$/);
      writeFileSync(join(dir, 'memory', '2026-09-30.md'), 'the plan\n');
      expect(await memoryFingerprint(p, 'ref', 'kitchen')).not.toBe(a);
    } finally {
      // Nobody reads it now. A reader that hangs on it (the fault) is let go: it reads an end of file.
      try { closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* no reader: as it should be */ }
    }
  });

  it('is unknown, not "unchanged", when the shell says nothing', async () => {
    const provider = { execShell: async () => ({ code: 0, stdout: '', stderr: '' }) } as unknown as RuntimeProvider;
    expect(await memoryFingerprint(provider, 'ref', 'kitchen')).toBeUndefined();
  });
});

describe('health says when its AI source last answered', () => {
  it('reports the last answer, then a refusal since, then the recovery', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    const a = w.store.getAgent('a1')!;
    expect(aiSourceHealth(w.store, a)).toMatchObject({ lastAnsweredAt: undefined });
    expect(aiSourceHealth(w.store, a).refusingSince).toBeUndefined();
    w.store.setUsageCursor('a1', '2026-09-30T10:00:00.000Z', '2026-09-30T10:00:00.000Z');
    expect(aiSourceHealth(w.store, a)).toMatchObject({ lastAnsweredAt: '2026-09-30T10:00:00.000Z' });
    expect(aiSourceHealth(w.store, a).refusingSince).toBeUndefined();
    // Refused (429) after that answer: refusing since then.
    w.store.addLimitHit('a1', a.aiProfileId, '2026-09-30T11:00:00.000Z', 'm');
    w.store.addLimitHit('a1', a.aiProfileId, '2026-09-30T12:00:00.000Z', 'm');
    expect(aiSourceHealth(w.store, a)).toMatchObject({ refusingSince: '2026-09-30T11:00:00.000Z', refusal: 'refused' });
    // It answered again: no longer refusing.
    w.store.noteUsageOk('a1', '2026-09-30T13:00:00.000Z');
    expect(aiSourceHealth(w.store, a).refusingSince).toBeUndefined();
    // A failed call (an expired login, say) in a later slot.
    w.store.addModelCallSlots('a1', a.aiProfileId, new Map([['2026-09-30T14:05', { ok: 0, limited: 0, failed: 2 }]]));
    expect(aiSourceHealth(w.store, a)).toMatchObject({ refusingSince: '2026-09-30T14:05:00.000Z', refusal: 'failed' });
  });

  it('rides on the health route', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    w.store.setUsageCursor('a1', '2026-09-30T10:00:00.000Z', '2026-09-30T10:00:00.000Z');
    const res = await w.f.inject({ method: 'GET', url: '/v1/agents/a1/health', headers: as() });
    expect(res.json().aiSource).toMatchObject({ lastAnsweredAt: '2026-09-30T10:00:00.000Z' });
  });
});
