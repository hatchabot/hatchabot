import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUTO_KEEP,
  MAX_FILE_BYTES,
  captureSnapshot,
  readCoreFile,
  readCoreFiles,
  workspacePath,
  restoreSnapshot,
  recoverSnapshotRestore,
  resumeSnapshotRestore,
  SnapshotError,
} from '../src/orchestrator/files/snapshots.js';
import { setStepHookForTests, SimulatedCrash } from '../src/orchestrator/coordination/operations.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import type { TemplateParam } from '../src/domain/types.js';
import { fixtureShell, putPath } from './helpers/scriptEnv.js';
import { quietOperations } from './helpers/quietOperations.js';
import { onShell } from './helpers/modelCommands.js';

/**
 * A core-file read: `head -c N` of the file, or the checked read a snapshot
 * makes (`node - …`, HB-2041), which reads one byte past the cap as head did.
 */
const isRead = (script: string) => script.startsWith('head -c') || script.startsWith('node - ');
const readCap = (script: string) => script.startsWith('node - ') ? MAX_FILE_BYTES + 1 : Number(script.match(/^head -c (\d+)/)?.[1] ?? Infinity);

/** MockProvider.execShell returns a canned 'sh' response; drive it per call. */
function fileWorld(initial: Record<string, string>) {
  const store = new Store(new Database(':memory:'));
  const provider = new MockProvider();
  const files = { ...initial };
  // read → contents of whichever core file the script names; write → capture it.
  (provider as any).execShell = async (_ref: string, script: string) => {
    provider.execLog.push(['sh', script]);
    const m = script.match(/agents\/[^/]+\/agent\/([A-Za-z.]+)/);
    const name = m?.[1] ?? '';
    if (isRead(script)) {
      // Model the real `head -c N` truncation, so a test can tell the
      // difference between reading N and reading N+1 bytes.
      const n = readCap(script);
      return { code: 0, stdout: (files[name] ?? '').slice(0, n), stderr: '' };
    }
    const b64 = script.match(/echo "([^"]+)"/)?.[1] ?? '';
    files[name] = Buffer.from(b64, 'base64').toString('utf8');
    return { code: 0, stdout: '', stderr: '' };
  };
  store.insertAgent({
    id: 'a1', ownerId: 'o', name: 'A', slug: 'a1', state: 'PROVISIONING',
    aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: true,
    createdAt: 'now', updatedAt: 'now',
  });
  store.setAgentRuntimeRef('a1', 'mock://a1');
  store.setAgentState('a1', 'RUNNING');
  return { store, provider, files, deps: { store, operations: quietOperations(store), provider } };
}

const SEED = {
  'SOUL.md': '# Kitchen\nA helpful cook.\n',
  'AGENTS.md': '# Kitchen\n\n## Memory policy\n- shared\n',
  'MEMORY.md': '# Memory\n- The owner likes soup\n',
};

describe('captureSnapshot', () => {
  it('masks a snapshot label before the stored 64-character cut', async () => {
    const w = fileWorld(SEED);
    const prefix = 'x'.repeat(45);
    const identity = ['owner-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
    const snapshot = await captureSnapshot(w.deps, 'a1', { label: prefix + identity });
    expect(w.store.getSnapshot('a1', snapshot.id)?.label).toBe(prefix + '<redacted>');
  });

  it('captures the three core files and lists them newest-first', async () => {
    const w = fileWorld(SEED);
    const first = await captureSnapshot(w.deps, 'a1', { label: 'good state' });
    expect(first.files.sort()).toEqual(['AGENTS.md', 'MEMORY.md', 'SOUL.md']);

    w.files['MEMORY.md'] += '- and bread\n';
    await captureSnapshot(w.deps, 'a1', { reason: 'pre-edit' });
    const list = w.store.listSnapshots('a1');
    expect(list).toHaveLength(2);
    expect(list[0]!.reason).toBe('pre-edit'); // newest first
    expect(list[1]!.label).toBe('good state');
    expect(list[1]!.bytes).toBeGreaterThan(0);
  });

  it('refuses when the agent is not running', async () => {
    const w = fileWorld(SEED);
    w.store.setAgentState('a1', 'STOPPED');
    await expect(captureSnapshot(w.deps, 'a1')).rejects.toBeInstanceOf(SnapshotError);
  });

  it('refuses an oversized file instead of silently truncating it', async () => {
    const w = fileWorld({ ...SEED, 'MEMORY.md': 'x'.repeat(300 * 1024) });
    await expect(captureSnapshot(w.deps, 'a1')).rejects.toBeInstanceOf(SnapshotError);
    // nothing half-captured
    expect(w.store.listSnapshots('a1')).toHaveLength(0);
  });

  it('detects a file just one byte over the cap', async () => {
    // Only possible because capture reads MAX_FILE_BYTES + 1: reading exactly
    // the cap makes oversize indistinguishable from a file of exactly the cap.
    const w = fileWorld({ ...SEED, 'MEMORY.md': 'x'.repeat(MAX_FILE_BYTES + 1) });
    await expect(captureSnapshot(w.deps, 'a1')).rejects.toBeInstanceOf(SnapshotError);
  });

  it('accepts a file of exactly the cap', async () => {
    const w = fileWorld({ ...SEED, 'MEMORY.md': 'x'.repeat(MAX_FILE_BYTES) });
    const snap = await captureSnapshot(w.deps, 'a1');
    expect(snap.files).toContain('MEMORY.md');
  });

  it('refuses when the files come back empty (unhealthy runtime)', async () => {
    const w = fileWorld({});
    await expect(captureSnapshot(w.deps, 'a1')).rejects.toBeInstanceOf(SnapshotError);
  });

  it('prunes automatic snapshots but keeps named ones forever', async () => {
    const w = fileWorld(SEED);
    await captureSnapshot(w.deps, 'a1', { label: 'keep me' }); // manual
    for (let i = 0; i < AUTO_KEEP + 5; i++) {
      w.files['MEMORY.md'] = `# Memory\n- note ${i}\n`;
      await captureSnapshot(w.deps, 'a1', { reason: 'pre-edit' });
    }
    const list = w.store.listSnapshots('a1');
    expect(list.filter((s) => s.reason === 'pre-edit')).toHaveLength(AUTO_KEEP);
    expect(list.some((s) => s.label === 'keep me')).toBe(true);
  });

  it('skips an automatic snapshot identical to the newest one, never a named one (review, 2026-09-29)', async () => {
    const w = fileWorld(SEED);
    const first = await captureSnapshot(w.deps, 'a1', { reason: 'pre-rebuild' });
    const again = await captureSnapshot(w.deps, 'a1', { reason: 'pre-rebuild' });
    expect(again.id).toBe(first.id); // the rebuild-twice case: one row, not two
    expect(w.store.listSnapshots('a1')).toHaveLength(1);
    // A named snapshot of the same files is still its own row.
    await captureSnapshot(w.deps, 'a1', { label: 'named' });
    expect(w.store.listSnapshots('a1')).toHaveLength(2);
    // Any change is a new version.
    w.files['SOUL.md'] += 'Also bakes.\n';
    const changed = await captureSnapshot(w.deps, 'a1', { reason: 'pre-rebuild' });
    expect(changed.id).not.toBe(first.id);
    expect(w.store.listSnapshots('a1')).toHaveLength(3);
  });
});

describe('restoreSnapshot', () => {
  it('refuses to restore when the current files cannot be snapshotted first (use-case audit, 2026-09-27)', async () => {
    const w = fileWorld({ 'SOUL.md': 'soul', 'AGENTS.md': 'agents', 'MEMORY.md': 'short memory' });
    const snap = await captureSnapshot(w.deps, 'a1', { reason: 'manual', label: 'early' });
    w.files['MEMORY.md'] = 'x'.repeat(MAX_FILE_BYTES + 1); // grew past what a snapshot holds
    await expect(restoreSnapshot(w.deps, 'a1', snap.id)).rejects.toThrow(/nothing was changed/);
    expect(w.files['MEMORY.md']!.length).toBe(MAX_FILE_BYTES + 1); // untouched
  });

  it("the safety copy taken at the limit never prunes the snapshot being restored (A40)", async () => {
    const w = fileWorld(SEED);
    const tick = () => new Promise((r) => setTimeout(r, 3));
    const target = await captureSnapshot(w.deps, 'a1', { reason: 'pre-edit' });
    for (let i = 1; i < AUTO_KEEP; i++) {
      await tick();
      w.files['MEMORY.md'] = `# Memory\n- note ${i}\n`;
      await captureSnapshot(w.deps, 'a1', { reason: 'pre-edit' });
    }
    await tick();
    w.files['MEMORY.md'] = 'changed since';
    await restoreSnapshot(w.deps, 'a1', target.id);
    expect(w.store.getSnapshot('a1', target.id)).toBeTruthy();   // a restart part-way still has it to finish with
    expect(w.files['MEMORY.md']).toBe(SEED['MEMORY.md']);
  });

  it('puts the old files back and snapshots the current state first', async () => {
    const w = fileWorld(SEED);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'before the mess' });

    // the agent's memory gets mangled
    w.files['MEMORY.md'] = 'oops, everything deleted';
    w.files['SOUL.md'] = 'garbage';

    const res = await restoreSnapshot(w.deps, 'a1', good.id);
    expect(res.restored.sort()).toEqual(['AGENTS.md', 'MEMORY.md', 'SOUL.md']);
    expect(w.files['MEMORY.md']).toBe(SEED['MEMORY.md']);
    expect(w.files['SOUL.md']).toBe(SEED['SOUL.md']);

    // the mangled state is itself recoverable — the restore is undoable
    expect(res.safetySnapshotId).toBeTruthy();
    const undo = w.store.getSnapshot('a1', res.safetySnapshotId!)!;
    expect(undo.files['MEMORY.md']).toBe('oops, everything deleted');
  });

  it('a write failing partway says which files were already restored and where the way back is (issue #12)', async () => {
    const w = fileWorld(SEED);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'before the mess' });
    w.files['SOUL.md'] = 'garbage';
    w.files['MEMORY.md'] = 'mangled';
    const tail = 'x'.repeat(173);
    const identity = ['owner-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
    const write = w.provider.execShell.bind(w.provider);
    onShell(w.provider, async (ref, script, opts) =>
      script.includes('/MEMORY.md') && !isRead(script) ? { code: 1, stdout: '', stderr: identity + tail } : write(ref, script, opts));
    const order = Object.keys(w.store.getSnapshot('a1', good.id)!.files);
    const before = order.slice(0, order.indexOf('MEMORY.md'));
    const err = await restoreSnapshot(w.deps, 'a1', good.id).catch((e) => e);
    expect(err).toBeInstanceOf(SnapshotError);
    expect(err.userMessage).toContain("Couldn't write MEMORY.md: <redacted>" + tail);
    expect(err.userMessage).toContain(before.length ? `${before.join(', ')} ${before.length === 1 ? 'was' : 'were'} already restored` : 'Nothing was changed');
    expect(err.userMessage).toContain('"before restoring before the mess"');
    expect(w.files['MEMORY.md']).toBe('mangled');
    // A removal that fails says it the same way: a snapshot taken with no MEMORY.md, restored while there is one.
    delete w.files['MEMORY.md'];
    const none = await captureSnapshot(w.deps, 'a1', { label: 'no memory' });
    w.files['MEMORY.md'] = 'mangled';
    const removing = await restoreSnapshot(w.deps, 'a1', none.id).catch((e) => e);
    expect(removing).toBeInstanceOf(SnapshotError);
    expect(removing.userMessage).toContain("Couldn't remove MEMORY.md: <redacted>" + tail);
    expect(w.files['MEMORY.md']).toBe('mangled');
  });

  it('rejects an unknown snapshot id and a stopped agent', async () => {
    const w = fileWorld(SEED);
    await expect(restoreSnapshot(w.deps, 'a1', 'nope')).rejects.toBeInstanceOf(SnapshotError);
    const s = await captureSnapshot(w.deps, 'a1');
    w.store.setAgentState('a1', 'STOPPED');
    await expect(restoreSnapshot(w.deps, 'a1', s.id)).rejects.toBeInstanceOf(SnapshotError);
  });

  it('scopes snapshots per agent', async () => {
    const w = fileWorld(SEED);
    const s = await captureSnapshot(w.deps, 'a1');
    expect(w.store.getSnapshot('other-agent', s.id)).toBeUndefined();
    expect(w.store.deleteSnapshot('other-agent', s.id)).toBe(false);
    expect(w.store.deleteSnapshot('a1', s.id)).toBe(true);
  });
});

/**
 * The real read and write scripts, run by bash against a local folder standing in for the workspace.
 * At its real path, as the agent's own is: the checked read compares the file it opened with the
 * path it was given (HB-2041).
 */
function folderWorld() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hb-snap-')));
  const w = fileWorld({});
  const shell = fixtureShell(dir, ['bash', 'head', 'node', 'base64', 'mv', 'sha256sum', 'cut', 'wc', 'rm']);
  (w.provider as any).execShell = async (_ref: string, script: string) => {
    const local = putPath(script, workspacePath('a1', ''), `${dir}/`);
    const r = spawnSync('bash', ['-c', local], { ...shell, encoding: 'utf8' });
    if (r.error) throw r.error;
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
  return { ...w, dir };
}

describe('reading the core files', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('runs workspace scripts with the fixture home, tool path and working directory', async () => {
    const w = folderWorld(); dirs.push(w.dir);
    const result = await w.provider.execShell('mock://a1', 'printf "%s\n" "$HOME" "$PATH" "$PWD" "$GIT_CONFIG_VALUE_0"');
    expect(result.stdout.split('\n')).toEqual([w.dir, join(w.dir, 'bin'), w.dir, '/dev/null', '']);
  });

  it('refuses a snapshot when one file is there but cannot be read, instead of leaving it out (#66)', async () => {
    const w = folderWorld(); dirs.push(w.dir);
    writeFileSync(join(w.dir, 'SOUL.md'), 'soul\n');
    writeFileSync(join(w.dir, 'AGENTS.md'), 'agents\n');
    mkdirSync(join(w.dir, 'MEMORY.md')); // there, but not a file
    // The checked read (every read of a core file since HB-2051) refuses anything but a plain file (HB-2041).
    await expect(readCoreFile(w.provider, 'mock://a1', 'a1', 'MEMORY.md')).rejects.toThrow(/^MEMORY\.md is a folder/);
    await expect(readCoreFiles(w.provider, 'mock://a1', 'a1')).rejects.toThrow(/^MEMORY\.md is a folder, which a snapshot does not read — ask the agent to move it aside/);
    // A snapshot leaves a folder out and names it (HB-2062): it holds no text of the file.
    expect(await captureSnapshot(w.deps, 'a1')).toMatchObject({ label: 'manual snapshot — MEMORY.md was a folder, not kept', folders: ['MEMORY.md'] });
    // A plain file the read cannot open (its exit 3) still refuses the snapshot rather than leave it out.
    rmSync(join(w.dir, 'MEMORY.md'), { recursive: true });
    writeFileSync(join(w.dir, 'MEMORY.md'), 'memory\n');
    const run = w.provider.execShell.bind(w.provider);
    onShell(w.provider, async (ref, script) => script.includes('/MEMORY.md') ? { code: 3, stdout: '', stderr: '' } : run(ref, script));
    await expect(captureSnapshot(w.deps, 'a1')).rejects.toThrow(new SnapshotError('MEMORY.md is there but could not be read.'));
    expect(w.store.listSnapshots('a1')).toHaveLength(1);
  });

  it('a failed read is not a missing file (#66)', async () => {
    const w = fileWorld(SEED);
    (w.provider as any).execShell = async () => ({ code: 1, stdout: '', stderr: 'container is not running' });
    await expect(readCoreFiles(w.provider, 'mock://a1', 'a1')).rejects.toBeInstanceOf(SnapshotError);
  });

  it('keeps an empty file as empty, so restoring empties it again; a missing one is left out (#67)', async () => {
    const w = folderWorld(); dirs.push(w.dir);
    writeFileSync(join(w.dir, 'SOUL.md'), 'soul\n');
    writeFileSync(join(w.dir, 'AGENTS.md'), '');
    expect(await readCoreFiles(w.provider, 'mock://a1', 'a1')).toEqual({ 'SOUL.md': 'soul\n', 'AGENTS.md': '' });
    const snap = await captureSnapshot(w.deps, 'a1', { label: 'empty rules' });
    expect(snap.files.sort()).toEqual(['AGENTS.md', 'SOUL.md']);
    writeFileSync(join(w.dir, 'AGENTS.md'), 'filled in later\n');
    await restoreSnapshot(w.deps, 'a1', snap.id);
    expect(readFileSync(join(w.dir, 'AGENTS.md'), 'utf8')).toBe('');
  });
});

describe('a core file that was not there when the snapshot was taken (#214)', () => {
  const dirs: string[] = [];
  afterEach(() => { setStepHookForTests(undefined); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('is taken away by the restore; an empty one is emptied, a filled one refilled; the safety copy keeps the newer file', async () => {
    const w = folderWorld(); dirs.push(w.dir);
    writeFileSync(join(w.dir, 'SOUL.md'), 'A calm cook.\n');
    writeFileSync(join(w.dir, 'AGENTS.md'), '');
    const snap = await captureSnapshot(w.deps, 'a1', { label: 'before memory' });
    expect(snap.files.sort()).toEqual(['AGENTS.md', 'SOUL.md']);
    writeFileSync(join(w.dir, 'SOUL.md'), 'A loud cook.\n');
    writeFileSync(join(w.dir, 'AGENTS.md'), 'rules added later\n');
    writeFileSync(join(w.dir, 'MEMORY.md'), '- The owner likes bread\n');
    const r = await restoreSnapshot(w.deps, 'a1', snap.id);
    expect(existsSync(join(w.dir, 'MEMORY.md'))).toBe(false);
    expect(readFileSync(join(w.dir, 'SOUL.md'), 'utf8')).toBe('A calm cook.\n');
    expect(readFileSync(join(w.dir, 'AGENTS.md'), 'utf8')).toBe('');
    expect(r.restored.sort()).toEqual(['AGENTS.md', 'MEMORY.md', 'SOUL.md']);
    // Undoable: the copy taken first still holds the newer memory.
    expect(w.store.getSnapshot('a1', r.safetySnapshotId!)!.files['MEMORY.md']).toBe('- The owner likes bread\n');
  });

  it('a restore finished after a restart takes it away too; a revert puts it back', async () => {
    for (const action of ['finish', 'revert'] as const) {
      const w = folderWorld(); dirs.push(w.dir);
      writeFileSync(join(w.dir, 'SOUL.md'), 'soul\n');
      const snap = await captureSnapshot(w.deps, 'a1', { label: 'before memory' });
      writeFileSync(join(w.dir, 'MEMORY.md'), 'memory\n');
      setStepHookForTests((_op, k) => { if (k === 'file-written') throw new SimulatedCrash(); });
      await expect(restoreSnapshot(w.deps, 'a1', snap.id)).rejects.toBeInstanceOf(SimulatedCrash);
      setStepHookForTests(undefined);
      const op = w.store.listOperations(['a1'])[0]!;
      await recoverSnapshotRestore(w.deps, op.id, action);
      expect(existsSync(join(w.dir, 'MEMORY.md'))).toBe(action === 'revert');
    }
  });
});

describe('a restore and the setup-values layer (#68)', () => {
  it.each(['env', 'datasource'] as const)('refuses a saved file field reused for %s before changing files (HB-1916)', async target => {
    const w = fileWorld(SEED);
    const style: TemplateParam = { key: 'style', label: 'Style', type: 'text', required: false, target: 'soul' };
    w.store.setAgentParameters('a1', [style]);
    const snapshot = await captureSnapshot(w.deps, 'a1');
    w.files['SOUL.md'] = 'New instructions';
    const current = { ...style, target };
    w.store.setAgentParameters('a1', [current]);
    await expect(restoreSnapshot(w.deps, 'a1', snapshot.id)).rejects.toThrow(/style.*file field/);
    expect(w.files).toEqual({ ...SEED, 'SOUL.md': 'New instructions' });
    expect(w.store.getAgent('a1')!.parameters).toEqual([current]);
    w.store.setAgentParameters('a1', [{ ...current, key: 'new_key' }]);
    await restoreSnapshot(w.deps, 'a1', snapshot.id);
    expect(w.files).toEqual(SEED);
    expect(w.store.getAgent('a1')!.parameters).toEqual([style, { ...current, key: 'new_key' }]);
  });

  it.each(['restore', 'resume', 'finish', 'revert'])('%s preserves files and setup state on a layered field conflict', async action => {
    const w = fileWorld({ 'SOUL.md': 'saved' });
    const style: TemplateParam = { key: 'style', label: 'Style', type: 'text', required: false, target: 'soul' };
    w.store.setAgentParameters('a1', [style]);
    w.store.setAgentParamState('a1', { style: 'saved' }, { soul: '{{style}}' });
    const snap = await captureSnapshot(w.deps, 'a1', { label: 'saved' });
    expect(w.store.getSnapshot('a1', snap.id)?.fileFields).toBeUndefined();
    if (action !== 'restore') {
      Object.assign(w.files, { 'SOUL.md': 'before', 'MEMORY.md': 'later memory' });
      setStepHookForTests((_op, key) => { if (key === 'file-written') throw new SimulatedCrash(); });
      try { await expect(restoreSnapshot(w.deps, 'a1', snap.id)).rejects.toBeInstanceOf(SimulatedCrash); }
      finally { setStepHookForTests(undefined); }
      if (action === 'resume') delete w.files['MEMORY.md']; // files match, layer commit still pending
    }
    const fields = [{ ...style, target: 'env' as const }];
    const values = { mood: 'current' }, layer = { soul: 'current {{mood}}' };
    w.store.setAgentParameters('a1', fields);
    w.store.setAgentParamState('a1', values, layer);
    const before = { ...w.files };
    w.provider.execLog.length = 0;
    const op = w.store.listOperations(['a1'])[0];
    if (action === 'resume') {
      await resumeSnapshotRestore(w.deps, op!.id);
      expect(w.store.getOperation(op!.id)).toMatchObject({ status: 'held', outcome: expect.stringMatching(/style.*file field/) });
    } else {
      const result = action === 'restore' ? restoreSnapshot(w.deps, 'a1', snap.id) : recoverSnapshotRestore(w.deps, op!.id, action);
      await expect(result).rejects.toThrow(/style.*file field/);
    }
    expect(w.provider.execLog.every(([, script]) => script !== undefined && isRead(script))).toBe(true);
    expect(w.provider.written).toEqual([]);
    expect(w.files).toEqual(before);
    expect(w.store.getAgent('a1')).toMatchObject({ parameters: fields, paramValues: values, paramFiles: layer });
  });

  it('puts the layer and the values back with the files', async () => {
    const w = fileWorld({ ...SEED, 'SOUL.md': 'A calm cook.\n' });
    w.store.setAgentParamState('a1', { style: 'calm' }, { soul: 'A {{style}} cook.\n', persona: 'p {{style}}' });
    const before = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    // A direct edit rewrote SOUL.md and, with it, the layer; values changed too.
    w.files['SOUL.md'] = 'A loud cook who shouts.\n';
    w.store.setAgentParamState('a1', { style: 'loud' }, { soul: 'A {{style}} cook who shouts.\n', persona: 'p {{style}}' });
    await restoreSnapshot(w.deps, 'a1', before.id);
    const a = w.store.getAgent('a1')!;
    expect(w.files['SOUL.md']).toBe('A calm cook.\n');
    expect(a.paramFiles).toEqual({ soul: 'A {{style}} cook.\n', persona: 'p {{style}}' });
    expect(a.paramValues).toEqual({ style: 'calm' });
  });

  it('a snapshot from before the agent had a layer clears it; one from before layers were kept makes the files the layer', async () => {
    const w = fileWorld(SEED);
    const none = await captureSnapshot(w.deps, 'a1', { label: 'no layer yet' });
    w.store.setAgentParamState('a1', { style: 'calm' }, { soul: 'A {{style}} cook.\n' });
    w.files['SOUL.md'] = 'A calm cook.\n';
    await restoreSnapshot(w.deps, 'a1', none.id);
    expect(w.store.getAgent('a1')!.paramFiles).toBeUndefined();

    // A row written before v2.160.0 has no layer recorded.
    w.store.setAgentParamState('a1', { style: 'calm' }, { soul: 'A {{style}} cook.\n', agents: 'old rules' });
    w.store.insertSnapshot({ id: 'legacy', agentId: 'a1', label: 'old', reason: 'manual', files: { 'SOUL.md': 'An old cook.\n' }, createdAt: '2026-01-01T00:00:00Z' });
    await restoreSnapshot(w.deps, 'a1', 'legacy');
    expect(w.store.getAgent('a1')!.paramFiles).toEqual({ soul: 'An old cook.\n', agents: 'old rules' });
  });

  it.each([false, true])('restores the recorded fields without a setup layer (had fields: %s, HB-1197)', async (hadFields) => {
    const w = fileWorld(SEED);
    const old: TemplateParam = { key: 'style', label: 'Style', required: false, type: 'text', target: 'soul' };
    const newer: TemplateParam = { ...old, key: 'mood' };
    const env: TemplateParam = { ...old, key: 'connection', target: 'env' };
    if (hadFields) w.store.setAgentParameters('a1', [old]);
    const before = await captureSnapshot(w.deps, 'a1');
    w.store.setAgentParameters('a1', [newer, env]);
    w.store.setAgentParamState('a1', { mood: 'calm' }, { soul: '{{mood}}' });
    // Previous readers distinguish SQL NULL (unrecorded), JSON null (clear the
    // layer), and an object (install a layer) using only the params column.
    const raw = w.store.rawDb().prepare('SELECT params FROM snapshots WHERE id = ?').pluck().get(before.id);
    expect(typeof raw === 'string' ? JSON.parse(raw) : undefined).toBeNull();
    await restoreSnapshot(w.deps, 'a1', before.id);
    expect(w.store.getAgent('a1')!.paramFiles).toBeUndefined();
    expect(w.store.getAgent('a1')!.parameters).toEqual(hadFields ? [old, env] : [env]);
    w.store.setAgentParameters('a1', [newer, env]);
    w.store.insertSnapshot({ id: 'old-null', agentId: 'a1', label: 'old', reason: 'manual', params: null,
      files: SEED, createdAt: '2026-01-01' });
    await restoreSnapshot(w.deps, 'a1', 'old-null');
    expect(w.store.getAgent('a1')!.parameters).toEqual([newer, env]);
  });

  it('puts back the setup fields the layer was written for, and keeps the env and data-source fields set up since (HB-0966)', async () => {
    const STYLE: TemplateParam = { key: 'style', label: 'Style', required: false, type: 'text', default: 'calm', target: 'soul' };
    const MOOD: TemplateParam = { key: 'mood', label: 'Mood', required: false, type: 'text', default: 'sunny', target: 'soul' };
    const KEY: TemplateParam = { key: 'recipe_key', label: 'Recipe key', required: false, type: 'text', target: 'env' };
    const REPO: TemplateParam = { key: 'recipes', label: 'Recipes', required: false, type: 'text', target: 'datasource' };
    const w = fileWorld({ ...SEED, 'SOUL.md': 'A calm cook.\n' });
    w.store.setAgentParameters('a1', [STYLE, KEY]);
    w.store.setAgentParamState('a1', { style: 'calm' }, { soul: 'A {{style}} cook.\n' });
    const before = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    // A push renamed the field, rewrote the layer for it, and brought a data source.
    w.files['SOUL.md'] = 'A sunny cook.\n';
    w.store.setAgentParamState('a1', { mood: 'sunny' }, { soul: 'A {{mood}} cook.\n' });
    w.store.setAgentParameters('a1', [MOOD, { ...KEY, label: 'Recipe API key' }, REPO]);
    await restoreSnapshot(w.deps, 'a1', before.id);
    const a = w.store.getAgent('a1')!;
    expect(a.paramFiles).toEqual({ soul: 'A {{style}} cook.\n' });
    expect(a.parameters).toEqual([STYLE, { ...KEY, label: 'Recipe API key' }, REPO]);

    // A snapshot from before the fields were kept leaves them as they are.
    w.store.insertSnapshot({ id: 'older', agentId: 'a1', label: 'old', reason: 'manual', files: { 'SOUL.md': 'An old cook.\n' },
      params: { values: { mood: 'sunny' }, soul: 'An {{mood}} cook.\n' }, createdAt: '2026-01-01T00:00:00Z' });
    await restoreSnapshot(w.deps, 'a1', 'older');
    expect(w.store.getAgent('a1')!.parameters).toEqual([STYLE, { ...KEY, label: 'Recipe API key' }, REPO]);
  });

  it('keeps a field the description\'s layer still names, with its value, and the fields in their order (HB-0966)', async () => {
    const field = (key: string, label: string, target: TemplateParam['target'] = 'soul'): TemplateParam => ({ key, label, required: false, type: 'text', target });
    const TOWN = field('town', 'Town'), CITY = field('city', 'City'), KEY = field('recipe_key', 'Recipe key', 'env');
    const w = fileWorld({ ...SEED, 'SOUL.md': 'A cook from Springfield.\n' });
    w.store.setAgentParameters('a1', [TOWN, KEY]);
    w.store.setAgentParamState('a1', { town: 'Springfield' }, { soul: 'A cook from {{town}}.\n', persona: 'The {{town}} cook' });
    const before = await captureSnapshot(w.deps, 'a1', { label: 'town' });
    // A push renamed town to city, in the files and in the description.
    w.files['SOUL.md'] = 'A cook from Ogdenville.\n';
    w.store.setAgentParamState('a1', { city: 'Ogdenville' }, { soul: 'A cook from {{city}}.\n', persona: 'The {{city}} cook' });
    w.store.setAgentParameters('a1', [CITY, KEY]);
    await restoreSnapshot(w.deps, 'a1', before.id);
    const a = w.store.getAgent('a1')!;
    expect(a.paramFiles).toEqual({ soul: 'A cook from {{town}}.\n', persona: 'The {{city}} cook' });
    expect(a.parameters).toEqual([TOWN, CITY, KEY]);
    expect(a.paramValues).toEqual({ town: 'Springfield', city: 'Ogdenville' });
    // Every {{key}} the layers name is a field the values panel asks for.
    const named = [a.paramFiles!.soul!, a.paramFiles!.persona!].flatMap((t) => [...t.matchAll(/\{\{\s*([a-z0-9_]+)\s*\}\}/g)].map((m) => m[1]));
    expect(named.every((k) => a.parameters!.some((f) => f.key === k))).toBe(true);

    // The fields keep the agent's order: a restored one where it stands now, not all of them first.
    const MOOD = field('mood', 'Mood');
    w.store.setAgentParameters('a1', [TOWN, KEY, MOOD]);
    w.store.setAgentParamState('a1', { town: 'Springfield', mood: 'calm' }, { soul: 'A {{mood}} cook from {{town}}.\n' });
    const both = await captureSnapshot(w.deps, 'a1', { label: 'both' });
    w.store.setAgentParameters('a1', [{ ...TOWN, label: 'Home town' }, KEY, { ...MOOD, label: 'Temper' }]);
    await restoreSnapshot(w.deps, 'a1', both.id);
    expect(w.store.getAgent('a1')!.parameters).toEqual([TOWN, KEY, MOOD]);
  });
});
