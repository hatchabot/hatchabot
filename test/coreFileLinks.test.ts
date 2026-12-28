/**
 * A core file (SOUL.md, AGENTS.md, MEMORY.md) that is a link is never read
 * through (HB-2033, HB-2041): the editor's read refuses it and says how to put
 * a file in its place; a snapshot leaves it out, keeping the other files, and
 * names it; a restore goes ahead, replacing the link, and reverting to the copy
 * taken before removes that file rather than put the link or its text back.
 * Apply values never writes what a link led to back as the agent's own file.
 * Nor do Apply values and a definition push read a child's or the live
 * AGENTS.md through one (HB-2051). A folder named like a core file is moved
 * aside by a restore, Finish and Revert, never deleted (HB-2058), and left
 * out of every snapshot, named (HB-2062). The AGENTS.md docs sync leaves a
 * link as it is and says so (HB-2061).
 * The scripts run for real, against a folder of this test standing in for the
 * agent's home, with real links in it.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUTO_KEEP, autoSnapshot, captureSnapshot, CoreFileLinkError, readCoreFile, recoverSnapshotRestore, restoreSnapshot, resumeSnapshotRestore, SnapshotError,
} from '../src/orchestrator/files/snapshots.js';
import { AGENT_HOME } from '../src/orchestrator/files/agentFiles.js';
import { syncDataSourceDocs, syncInstallDocs, syncMemoryBudget } from '../src/orchestrator/files/agentsMd.js';
import { installConventionsSection } from '../src/openclaw/workspace.js';
import { readTemplateOriginal } from '../src/orchestrator/transfer/template.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import { setStepHookForTests, SimulatedCrash } from '../src/orchestrator/coordination/operations.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { workspaceExtractScript } from '../src/providers/localDockerProvider.js';
import { Store } from '../src/store/store.js';
import { fixtureBin, fixtureShell, putPath, scriptEnv } from './helpers/scriptEnv.js';
import { onShell } from './helpers/modelCommands.js';
import { quietOperations } from './helpers/quietOperations.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';

/** What the link leads to: made-up text standing in for a file of the agent's home it should never show. */
const ELSEWHERE = 'gateway settings of the Rivergate kitchen agent (made up)\n';

let dir = '';
afterEach(() => { setStepHookForTests(undefined); if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });

/**
 * A home with the agent's workspace in it (`.openclaw/agents/<slug>/agent`), and
 * a file outside the workspace, in the home, standing in for its config.
 */
function home(slug: string) {
  // Resolved: the reader compares the opened file's real path with the one it was given.
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'hb-core-links-')));
  const ws = join(dir, 'home', '.openclaw', 'agents', slug, 'agent');
  mkdirSync(ws, { recursive: true });
  const settings = join(dir, 'home', '.openclaw', 'settings.json');
  writeFileSync(settings, ELSEWHERE);
  const shell = fixtureShell(dir, ['bash', 'node', 'head', 'cat', 'base64', 'sha256sum', 'wc', 'mv', 'rm', 'ln', 'od', 'tr', 'realpath', 'cut', 'mkdir', 'chmod', 'tar', 'gzip', 'stat', 'cp']);
  // This test's home, kept: a docs sync a push set off may run once the next test has made its own.
  const root = dir;
  /** Run the script the agent's container (or a one-shot on its volume) would run, with its home here; `args` are its $0, $1… */
  const run = (script: string, input?: Buffer, args: string[] = []) => {
    const local = putPath(script, AGENT_HOME, join(root, 'home'));
    const argv = args.map((a) => putPath(a, AGENT_HOME, join(root, 'home')));
    try { return { code: 0, stdout: execFileSync('bash', ['-c', local, ...argv], { ...shell, input, encoding: 'utf8', maxBuffer: 16 << 20 }), stderr: '' }; }
    catch (err: any) { return { code: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') }; }
  };
  const path = (name: string) => join(ws, name);
  /** Make a core file a link to the home's settings file (made new each time). */
  const linkOut = (name: string) => { rmSync(path(name), { recursive: true, force: true }); symlinkSync('../../../settings.json', path(name)); };
  const settingsUntouched = () => expect(readFileSync(settings, 'utf8')).toBe(ELSEWHERE);
  return { ws, run, path, linkOut, settings, settingsUntouched, shell };
}

describe('the editor never opens a core file through a link (HB-2033)', () => {
  it('refuses a link of any kind, a folder too, and says what to do; a Save or an upload puts a file in its place', async () => {
    const w = await makeWorld();
    try {
      const id = await seedRunningAgent(w);
      const slug = w.store.getAgent(id)!.slug;
      const h = home(slug);
      const original = w.provider.execShell.bind(w.provider);
      onShell(w.provider, async (ref, script, opts) => script.includes(AGENT_HOME) ? h.run(script) : original(ref, script, opts));
      w.provider.writeToVolume = async (_ref, argv, input) => h.run(argv[2]!, input);
      writeFileSync(h.path('AGENTS.md'), '# How the kitchen agent works\n');
      writeFileSync(h.path('notes.md'), 'unshared notes\n');
      h.linkOut('SOUL.md');
      symlinkSync('notes.md', h.path('MEMORY.md'));
      const get = (name: string) => w.f.inject({ method: 'GET', url: `/v1/agents/${id}/files/${name}`, headers: as() });
      const upload = "upload a file named SOUL.md into the agent's workspace from its Files tab to put one in its place";

      for (const name of ['SOUL.md', 'MEMORY.md']) {
        const res = await get(name);
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json().error).toBe(`${name} is a link, which the editor does not open. ` +
          `To edit it here, upload a file named ${name} into the agent's workspace from its Files tab to put one in its place.`);
        expect(res.body).not.toContain('gateway settings');
        expect(res.body).not.toContain('unshared notes');
      }
      // A plain file still opens through the same read, and one not there opens empty.
      expect((await get('AGENTS.md')).json()).toMatchObject({ name: 'AGENTS.md', content: '# How the kitchen agent works\n' });
      rmSync(h.path('MEMORY.md'));
      expect((await get('MEMORY.md')).json()).toEqual({ name: 'MEMORY.md', content: '', revision: null, missing: true });
      // A link that leads nowhere is a link too; a hard link (a second name of the settings file) is refused as well.
      rmSync(h.path('SOUL.md'));
      symlinkSync('gone.md', h.path('SOUL.md'));
      expect((await get('SOUL.md')).statusCode).toBe(409);
      rmSync(h.path('SOUL.md'));
      linkSync(h.settings, h.path('SOUL.md'));
      const hard = await get('SOUL.md');
      expect(hard.json().error).toBe(`SOUL.md is a hard link (a second name of another file), which the editor does not open. To edit it here, ${upload}.`);
      expect(hard.body).not.toContain('gateway settings');
      // A folder, or a link to one, is not replaced by an upload: the agent moves it aside.
      rmSync(h.path('SOUL.md'));
      mkdirSync(h.path('SOUL.md'));
      expect((await get('SOUL.md')).json().error).toBe('SOUL.md is a folder, which the editor does not open. To edit it here, ask the agent to move it aside, then open it again.');
      rmSync(h.path('SOUL.md'), { recursive: true });
      symlinkSync('..', h.path('SOUL.md'));
      expect((await get('SOUL.md')).json().error).toBe('SOUL.md is a link to a folder, which the editor does not open. To edit it here, ask the agent to move it aside, then open it again.');
      // A fifo (or a socket) holds no text, and an upload with "replace" renames a file over it (below).
      rmSync(h.path('SOUL.md'));
      execFileSync('mkfifo', [h.path('SOUL.md')]);
      expect((await get('SOUL.md')).json().error).toBe(`SOUL.md is not a plain file, which the editor does not open. To edit it here, ${upload}, then open it again.`);

      // Saved from the editor (or the API), a file of its own takes the link's place: the target is untouched,
      // and the snapshot taken first keeps the other two files and says SOUL.md was left out.
      h.linkOut('SOUL.md');
      writeFileSync(h.path('MEMORY.md'), '# Memory\n');
      const put = await w.f.inject({ method: 'PUT', url: `/v1/agents/${id}/files/SOUL.md`, headers: as(), payload: { content: 'A calm cook.\n' } });
      expect(put.statusCode, put.body).toBe(200);
      expect(lstatSync(h.path('SOUL.md')).isSymbolicLink()).toBe(false);
      expect(readFileSync(h.path('SOUL.md'), 'utf8')).toBe('A calm cook.\n');
      h.settingsUntouched();
      expect((await get('SOUL.md')).json()).toMatchObject({ name: 'SOUL.md', content: 'A calm cook.\n' });
      const [before] = w.store.listSnapshots(id);
      expect(before).toMatchObject({ reason: 'pre-edit', label: 'before an edit — SOUL.md was a link, not kept' });
      expect(w.store.getSnapshot(id, before!.id)!.files).toEqual({ 'AGENTS.md': '# How the kitchen agent works\n', 'MEMORY.md': '# Memory\n' });

      // The Files tab's upload, the way every refusal above points: refused without "replace", then it
      // replaces the link itself and leaves what it led to as it was.
      h.linkOut('SOUL.md');
      const sent = (overwrite: boolean) => w.f.inject({
        method: 'PUT', url: `/v1/agents/${id}/fs/file?path=${encodeURIComponent(`.openclaw/agents/${slug}/agent`)}&name=SOUL.md${overwrite ? '&overwrite=1' : ''}`,
        headers: { ...as(), 'content-type': 'application/octet-stream' }, payload: Buffer.from('A cook from Springfield.\n'),
      });
      const asked = await sent(false);
      expect(asked.statusCode, asked.body).toBe(409);
      expect(lstatSync(h.path('SOUL.md')).isSymbolicLink()).toBe(true);
      const replaced = await sent(true);
      expect(replaced.statusCode, replaced.body).toBe(200);
      expect(lstatSync(h.path('SOUL.md')).isSymbolicLink()).toBe(false);
      h.settingsUntouched();
      expect((await get('SOUL.md')).json()).toMatchObject({ name: 'SOUL.md', content: 'A cook from Springfield.\n' });
      expect(w.store.listSnapshots(id).flatMap((s) => Object.values(w.store.getSnapshot(id, s.id)!.files))).not.toContain(ELSEWHERE);
      // A fifo gives way to it the same way, as its refusal says.
      rmSync(h.path('SOUL.md'));
      execFileSync('mkfifo', [h.path('SOUL.md')]);
      const overFifo = await sent(true);
      expect(overFifo.statusCode, overFifo.body).toBe(200);
      expect(lstatSync(h.path('SOUL.md')).isFile()).toBe(true);
      expect((await get('SOUL.md')).json()).toMatchObject({ name: 'SOUL.md', content: 'A cook from Springfield.\n' });
    } finally { await w.routes?.stop(); await w.f.close(); }
  });

  it("Apply values never writes back what a link led to as the agent's own file, nor names a snapshot it did not take", async () => {
    const w = await makeWorld();
    try {
      const id = await seedRunningAgent(w);
      const slug = w.store.getAgent(id)!.slug;
      const h = home(slug);
      const original = w.provider.execShell.bind(w.provider);
      // AGENTS.md's write fails, so the files written before it go back as they were.
      onShell(w.provider, async (ref, script, opts) => !script.includes(AGENT_HOME) ? original(ref, script, opts)
        : /AGENTS\.md"?\.tmp-/.test(script) && script.includes('mv -fT') ? { code: 1, stdout: '', stderr: 'disk full' } : h.run(script));
      w.store.setAgentParameters(id, [{ key: 'style', label: 'Style', type: 'text', required: false, target: 'soul' }]);
      w.store.setAgentParamState(id, { style: 'calm' }, { soul: 'A {{style}} cook.\n', agents: '# Rules, {{style}}\n' });
      h.linkOut('SOUL.md');
      writeFileSync(h.path('AGENTS.md'), '# Rules, calm\n');
      // Too big to keep: no snapshot can be taken before the change (a folder is left out of one now, HB-2062).
      writeFileSync(h.path('MEMORY.md'), 'x'.repeat(256 * 1024 + 1));
      const res = await w.f.inject({ method: 'PUT', url: `/v1/agents/${id}/params`, headers: as(), payload: { values: { style: 'loud' } } });
      expect(res.statusCode, res.body).toBe(500);
      expect(res.json().error).toBe("Write failed, and SOUL.md could not be put back; no snapshot could be taken before the change (the agent's events say why), so put it back by hand.");
      // SOUL.md keeps the new text: what the link led to never became the agent's own SOUL.md.
      expect(readFileSync(h.path('SOUL.md'), 'utf8')).toBe('A loud cook.\n');
      h.settingsUntouched();
      expect(readFileSync(h.path('AGENTS.md'), 'utf8')).toBe('# Rules, calm\n');
      expect(w.store.listSnapshots(id)).toEqual([]);
    } finally { await w.routes?.stop(); await w.f.close(); }
  });
});

/** A running agent on a real folder: its store, and a provider whose shells run there. */
function diskWorld() {
  const h = home('kitchen');
  const store = new Store(new Database(':memory:'));
  const provider = new MockProvider();
  // A one-shot on its volume sees the same folder as its container's shell, which a stopped agent's cannot run.
  const stopped = { code: 1, stdout: '', stderr: 'the container is not running (made up)' };
  onShell(provider, async (_ref, script) => store.getAgent('a1')?.state === 'STOPPED' ? stopped : h.run(script),
    { volume: async (_ref, script) => h.run(script) });
  store.insertAgent({
    id: 'a1', ownerId: 'o', name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING',
    aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
  });
  store.setAgentRuntimeRef('a1', 'mock://a1');
  store.setAgentState('a1', 'RUNNING');
  const deps = { store, operations: quietOperations(store), provider };
  /** Every text any snapshot of the agent holds. */
  const stored = () => store.listSnapshots('a1').flatMap((s) => Object.values(store.getSnapshot('a1', s.id)!.files));
  const write = (files: Record<string, string>) => { for (const [n, t] of Object.entries(files)) { rmSync(h.path(n), { force: true }); writeFileSync(h.path(n), t); } };
  const read = (name: string) => readFileSync(h.path(name), 'utf8');
  const isLink = (name: string) => lstatSync(h.path(name), { throwIfNoEntry: false })?.isSymbolicLink() === true;
  const gone = (name: string) => lstatSync(h.path(name), { throwIfNoEntry: false }) === undefined;
  return { ...h, store, deps, stored, write, read, isLink, gone };
}

const SOUL = 'A {{style}} cook.\n';
const PLAIN = { 'SOUL.md': 'A calm cook.\n', 'AGENTS.md': '# Rules\n', 'MEMORY.md': '# Memory\n' };

describe('a snapshot never reads through a link (HB-2041)', () => {
  it('leaves a linked SOUL.md out, keeps AGENTS.md and MEMORY.md, and says so in its name', async () => {
    const w = diskWorld();
    w.write({ 'AGENTS.md': '# Rules\n', 'MEMORY.md': '# Memory\n' });
    w.linkOut('SOUL.md');
    const taken = await captureSnapshot(w.deps, 'a1', { label: 'with a link' });
    expect(taken).toMatchObject({ label: 'with a link — SOUL.md was a link, not kept', files: ['AGENTS.md', 'MEMORY.md'], leftOut: ['SOUL.md'] });
    expect(w.store.getSnapshot('a1', taken.id)!.files).toEqual({ 'AGENTS.md': '# Rules\n', 'MEMORY.md': '# Memory\n' });
    // An automatic one (before an edit, setup values, a push, a rebuild) keeps their copy from before the change too.
    w.write({ 'MEMORY.md': '# Memory\n- later\n' });
    const auto = await autoSnapshot(w.deps, 'a1', 'pre-params');
    expect(auto).toMatchObject({ label: 'before its setup values or definition changed — SOUL.md was a link, not kept', files: ['AGENTS.md', 'MEMORY.md'] });
    expect(w.store.getSnapshot('a1', auto!.id)!.files['MEMORY.md']).toBe('# Memory\n- later\n');
    // A hard link, and a link within the workspace, are left out the same way; all three links make a snapshot with no files.
    rmSync(w.path('AGENTS.md'));
    linkSync(w.settings, w.path('AGENTS.md'));
    rmSync(w.path('MEMORY.md'));
    symlinkSync('SOUL.md', w.path('MEMORY.md'));
    const none = await captureSnapshot(w.deps, 'a1');
    expect(none).toMatchObject({ label: 'manual snapshot — SOUL.md, AGENTS.md and MEMORY.md were links, not kept', files: [] });
    expect(w.stored()).not.toContain(ELSEWHERE);
  });

  it('leaves a folder, a fifo or a socket named like a core file out of a snapshot by hand and an automatic one, and names it (HB-2062)', async () => {
    const w = diskWorld();
    w.write({ 'AGENTS.md': '# Rules\n', 'MEMORY.md': '# Memory\n' });
    mkdirSync(w.path('SOUL.md'));
    const lines: Array<[string, Record<string, unknown>]> = [];
    const deps = { ...w.deps, log: (event: string, detail: Record<string, unknown>) => { lines.push([event, detail]); } };
    const leftOut = () => lines.filter(([event]) => event === 'snapshot.left_out').map(([, d]) => d);
    // By hand: taken, the folder left out and named, as a restore's copy taken before does (HB-2058).
    const taken = await captureSnapshot(deps, 'a1', { label: 'with a folder' });
    expect(taken).toMatchObject({ label: 'with a folder — SOUL.md was a folder, not kept', files: ['AGENTS.md', 'MEMORY.md'], folders: ['SOUL.md'] });
    expect(w.store.getSnapshot('a1', taken.id)!.files).toEqual({ 'AGENTS.md': '# Rules\n', 'MEMORY.md': '# Memory\n' });
    expect(leftOut()).toEqual([{ agentId: 'a1', reason: 'manual', folders: ['SOUL.md'] }]);
    expect(eventLabel('snapshot.left_out', leftOut()[0]!)).toBe('a snapshot left out what it could not read: SOUL.md was a folder, not kept');
    // An automatic one (before an edit, setup values, a push, a rebuild) is taken too, not skipped: a fifo is named as well.
    rmSync(w.path('MEMORY.md'));
    execFileSync('mkfifo', [w.path('MEMORY.md')]);
    w.write({ 'AGENTS.md': '# Rules\n- later\n' });
    const auto = await autoSnapshot(deps, 'a1', 'pre-edit');
    expect(auto).toMatchObject({ label: 'before an edit — SOUL.md was a folder, not kept; MEMORY.md was not a plain file, not kept',
      files: ['AGENTS.md'], folders: ['SOUL.md'], others: ['MEMORY.md'] });
    expect(w.store.getSnapshot('a1', auto!.id)!.files).toEqual({ 'AGENTS.md': '# Rules\n- later\n' });
    expect(lines.some(([event]) => event === 'snapshot.auto_failed')).toBe(false);
    // With a link as well, each is named; a socket is not a plain file either.
    rmSync(w.path('MEMORY.md'));
    execFileSync('python3', ['-I', '-c', 'import os,socket,sys; os.chdir(os.path.dirname(sys.argv[1])); socket.socket(socket.AF_UNIX).bind(os.path.basename(sys.argv[1]))', w.path('MEMORY.md')]);
    w.linkOut('AGENTS.md');
    const all = await captureSnapshot(deps, 'a1');
    expect(all).toMatchObject({ label: 'manual snapshot — AGENTS.md was a link, not kept; SOUL.md was a folder, not kept; MEMORY.md was not a plain file, not kept', files: [] });
    expect(eventLabel('snapshot.left_out', leftOut().at(-1)!))
      .toBe('a snapshot left out what it could not read: AGENTS.md was a link, not kept; SOUL.md was a folder, not kept; MEMORY.md was not a plain file, not kept');
    // Nothing of them was changed, and nothing the link led to was kept.
    expect(statSync(w.path('SOUL.md')).isDirectory()).toBe(true);
    expect(lstatSync(w.path('MEMORY.md')).isSocket()).toBe(true);
    expect(w.isLink('AGENTS.md')).toBe(true);
    w.settingsUntouched();
    expect(w.stored()).not.toContain(ELSEWHERE);
    // An older line, which named links only, reads as it did.
    expect(eventLabel('snapshot.left_out', { agentId: 'a1', reason: 'manual', leftOut: ['SOUL.md'] })).toBe('a snapshot left out what it could not read: SOUL.md was a link, not kept');
  });
});

describe('a restore replaces a link and never writes what it led to (HB-2041)', () => {
  it('goes ahead while SOUL.md is a link; reverting to the copy taken before removes SOUL.md', async () => {
    const w = diskWorld();
    w.write(PLAIN);
    w.store.setAgentParamState('a1', { style: 'calm' }, { soul: SOUL });
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });

    w.linkOut('SOUL.md');
    w.write({ 'MEMORY.md': '# Memory\n- later\n' });
    w.store.setAgentParamState('a1', { style: 'loud' }, { soul: SOUL });
    const done = await restoreSnapshot(w.deps, 'a1', good.id);
    // One step: the link is replaced by the snapshot's file, what it led to is untouched.
    expect(w.isLink('SOUL.md')).toBe(false);
    expect([w.read('SOUL.md'), w.read('MEMORY.md')]).toEqual(['A calm cook.\n', '# Memory\n']);
    w.settingsUntouched();
    expect(w.store.getAgent('a1')).toMatchObject({ paramValues: { style: 'calm' }, paramFiles: { soul: SOUL } });
    // The copy taken before leaves the link out, holds no linked text, and the outcome says what reverting to it does.
    const safety = w.store.getSnapshot('a1', done.safetySnapshotId!)!;
    expect(safety.label).toBe('before restoring calm — SOUL.md was a link, not kept');
    expect(safety.files).toEqual({ 'AGENTS.md': '# Rules\n', 'MEMORY.md': '# Memory\n- later\n' });
    expect(w.stored()).not.toContain(ELSEWHERE);
    expect(w.store.listOperations(['a1'])[0]).toMatchObject({
      outcome: 'Restored its files from "calm". SOUL.md was a link; the copy taken before leaves it out, so reverting to it removes SOUL.md.' });

    // Reverting to it: SOUL.md goes, neither the link nor its text comes back.
    await restoreSnapshot(w.deps, 'a1', safety.id);
    expect(w.gone('SOUL.md')).toBe(true);
    expect(w.read('MEMORY.md')).toBe('# Memory\n- later\n');
    w.settingsUntouched();
  });

  it('removes a link the snapshot lacks, and replaces a link made after the safety copy was read', async () => {
    const w = diskWorld();
    w.write({ 'AGENTS.md': '# Rules\n', 'MEMORY.md': '# Memory\n' });
    const noSoul = await captureSnapshot(w.deps, 'a1', { label: 'no soul yet' });
    w.linkOut('SOUL.md');
    // The agent makes MEMORY.md a link between the safety copy's read and the restore's writes.
    setStepHookForTests((_op, key) => { if (key === 'safety-taken') w.linkOut('MEMORY.md'); });
    await restoreSnapshot(w.deps, 'a1', noSoul.id);
    expect(w.gone('SOUL.md')).toBe(true);
    expect(w.isLink('MEMORY.md')).toBe(false);
    expect(w.read('MEMORY.md')).toBe('# Memory\n');
    w.settingsUntouched();
    // Its safety copy left the linked SOUL.md out rather than store its text.
    expect(w.stored()).not.toContain(ELSEWHERE);
  });

  it.each(['finish', 'revert'] as const)('a held restore\'s %s replaces links made since, and never writes through them', async (action) => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'SOUL.md': 'A loud cook.\n', 'AGENTS.md': '# Loud rules\n' });
    w.linkOut('MEMORY.md');
    // Cut off after its first file, SOUL.md.
    setStepHookForTests((_op, key) => { if (key === 'file-written') throw new SimulatedCrash(); });
    await expect(restoreSnapshot(w.deps, 'a1', good.id)).rejects.toBeInstanceOf(SimulatedCrash);
    setStepHookForTests(undefined);
    expect(w.read('SOUL.md')).toBe('A calm cook.\n');
    // Meanwhile the agent makes AGENTS.md a link too.
    w.linkOut('AGENTS.md');
    await recoverSnapshotRestore(w.deps, w.store.listOperations(['a1'])[0]!.id, action);
    w.settingsUntouched();
    expect(w.isLink('AGENTS.md')).toBe(false);
    if (action === 'finish') {
      expect([w.read('SOUL.md'), w.read('AGENTS.md'), w.read('MEMORY.md')]).toEqual(Object.values(PLAIN));
    } else {
      // The copy taken before left the linked MEMORY.md out: reverting removes it.
      expect([w.read('SOUL.md'), w.read('AGENTS.md')]).toEqual(['A loud cook.\n', '# Loud rules\n']);
      expect(w.gone('MEMORY.md')).toBe(true);
    }
    expect(w.stored()).not.toContain(ELSEWHERE);
  });


  it('restores a row an older release wrote as it did', async () => {
    const w = diskWorld();
    w.write({ 'SOUL.md': 'A calm cook.\n', 'AGENTS.md': '# Rules\n' });
    // A row as an older release wrote it, whatever its text came from.
    w.store.insertSnapshot({ id: 'older', agentId: 'a1', label: 'old', reason: 'manual', params: null,
      files: { 'SOUL.md': 'An old cook.\n', 'AGENTS.md': '# Old rules\n' }, createdAt: '2026-01-01T00:00:00Z' });
    await restoreSnapshot(w.deps, 'a1', 'older');
    expect([w.read('SOUL.md'), w.read('AGENTS.md')]).toEqual(['An old cook.\n', '# Old rules\n']);
  });

  it("a share's read of a link still reports where it leads (HB-1938's rule), and reads nothing of a hard link (HB-2062)", async () => {
    const w = diskWorld();
    w.write({ 'MEMORY.md': 'shared notes' });
    symlinkSync('MEMORY.md', w.path('SOUL.md'));
    let target: string | undefined;
    expect(await readCoreFile(w.deps.provider, 'mock://a1', 'kitchen', 'SOUL.md', { onSharedLink: (t) => { target = t; } })).toBeUndefined();
    expect(target).toBe('MEMORY.md');
    // A hard link is a second name of a file that may be anywhere in the home: not read, and named as no file it can share.
    linkSync(w.settings, w.path('AGENTS.md'));
    target = undefined;
    expect(await readCoreFile(w.deps.provider, 'mock://a1', 'kitchen', 'AGENTS.md', { onSharedLink: (t) => { target = t; } })).toBeUndefined();
    expect(target).toBe('');
    // So a master's reads (Apply values on its first edit, a push of one with no layer) take nothing of it, and say
    // what it is (read as a file that is not there, Apply values stored a layer without it for good).
    const refusal = (name: string) => readTemplateOriginal(w.deps.provider, 'mock://a1', 'kitchen', name).then(() => undefined, (e: unknown) => e);
    expect(await refusal('AGENTS.md')).toMatchObject({ constructor: CoreFileLinkError, fileName: 'AGENTS.md', kind: 'hardlink' });
    // One within the workspace too: the share's rule names a link's target, and a hard link has none it can tell.
    rmSync(w.path('AGENTS.md'));
    linkSync(w.path('MEMORY.md'), w.path('AGENTS.md'));
    expect(await refusal('AGENTS.md')).toMatchObject({ constructor: CoreFileLinkError, kind: 'hardlink' });
    // A link out of the workspace has no target it can tell either: refused as a link.
    rmSync(w.path('AGENTS.md'));
    w.linkOut('AGENTS.md');
    expect(await refusal('AGENTS.md')).toMatchObject({ constructor: CoreFileLinkError, kind: 'link' });
    // One to a file of the workspace no share carries is left out, as HB-1938 leaves it (its target is named).
    rmSync(w.path('AGENTS.md'));
    symlinkSync('MEMORY.md', w.path('AGENTS.md'));
    expect(await readTemplateOriginal(w.deps.provider, 'mock://a1', 'kitchen', 'AGENTS.md')).toBeUndefined();
    // A plain file is read as before, and a link within the workspace to a file of the share still leads to it.
    rmSync(w.path('AGENTS.md'));
    w.write({ 'AGENTS.md': '# Rules\n' });
    expect(await readTemplateOriginal(w.deps.provider, 'mock://a1', 'kitchen', 'AGENTS.md')).toBe('# Rules\n');
    rmSync(w.path('SOUL.md'));
    symlinkSync('AGENTS.md', w.path('SOUL.md'));
    expect(await readTemplateOriginal(w.deps.provider, 'mock://a1', 'kitchen', 'SOUL.md')).toBe('# Rules\n');
    w.settingsUntouched();
  });
});

/** What another file of the home holds: a section Hatchabot keeps in AGENTS.md, made up, that must never reach one. */
const NOT_ITS_SECTIONS = '# Notes of the home (made up)\n\n## Data sources\n- the Rivergate pantry repository (made up)\n';

describe('a definition push and Apply values never read a child\'s or the live AGENTS.md through a link (HB-2051)', () => {
  /** A master (kitchen, its layer recorded: no file of its is read) and its child (pantry), on a real folder. */
  async function family() {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'm1', slug: 'kitchen' });
    await seedRunningAgent(w, { id: 'c1', slug: 'pantry', name: 'Pantry', accountId: 'pantrybot' });
    w.store.setAgentParent('c1', 'm1');
    w.store.setAgentParamState('m1', {}, { soul: 'A tidy cook.\n', agents: '# Kitchen rules\n' });
    const h = home('pantry');
    const notes = join(dir, 'home', '.openclaw', 'notes.md');
    writeFileSync(notes, NOT_ITS_SECTIONS);
    return { w, h, notes };
  }
  const push = (w: Awaited<ReturnType<typeof makeWorld>>) => w.f.inject({ method: 'POST', url: '/v1/agents/m1/push-definition', headers: as() });
  /** What is at a path, in the words of the cases below. */
  const kindOf = (path: string) => {
    const st = lstatSync(path);
    return st.isSymbolicLink() ? 'a link' : st.isDirectory() ? 'a folder' : st.nlink > 1 ? 'a hard link' : 'a file';
  };

  it('does not push a child whose AGENTS.md is a link, a hard link or a folder, says what to do, and changes nothing of it', async () => {
    const { w, h, notes } = await family();
    try {
      const original = w.provider.execShell.bind(w.provider);
      onShell(w.provider, async (ref, script, opts) => script.includes(AGENT_HOME) ? h.run(script) : original(ref, script, opts));
      writeFileSync(h.path('SOUL.md'), 'A pantry keeper.\n');
      const upload = "upload a file named AGENTS.md into the agent's workspace from its Files tab to put one in its place";
      const cases: Array<[string, () => void, string]> = [
        ['a link', () => symlinkSync('../../../notes.md', h.path('AGENTS.md')), `AGENTS.md is a link, which a push does not read — ${upload}, then push again`],
        ['a hard link', () => linkSync(notes, h.path('AGENTS.md')),
          `AGENTS.md is a hard link (a second name of another file), which a push does not read — ${upload}, then push again`],
        ['a folder', () => mkdirSync(h.path('AGENTS.md')), 'AGENTS.md is a folder, which a push does not read — ask the agent to move it aside, then push again'],
      ];
      for (const [what, make, words] of cases) {
        rmSync(h.path('AGENTS.md'), { recursive: true, force: true });
        make();
        const res = await push(w);
        // Still what it was: not written over with the master's file and what it led to.
        expect(kindOf(h.path('AGENTS.md')), what).toBe(what);
        expect(res.statusCode, `${what}: ${res.body}`).toBe(200);
        expect(res.json(), what).toEqual({ pushed: 0, results: [{ id: 'c1', name: 'Pantry', ok: false, error: words }] });
        expect(res.body).not.toContain('Rivergate');
        // Nothing of the child changed: its SOUL.md, what its AGENTS.md is, and no snapshot was taken.
        expect(readFileSync(h.path('SOUL.md'), 'utf8')).toBe('A pantry keeper.\n');
        expect(readFileSync(notes, 'utf8')).toBe(NOT_ITS_SECTIONS);
        expect(w.store.listSnapshots('c1')).toEqual([]);
      }
      expect(lstatSync(h.path('AGENTS.md')).isDirectory()).toBe(true);
      // With a file of its own in its place, as the words say, the push goes ahead.
      rmSync(h.path('AGENTS.md'), { recursive: true });
      writeFileSync(h.path('AGENTS.md'), '# Pantry rules\n');
      const res = await push(w);
      expect(res.json()).toEqual({ pushed: 1, results: [{ id: 'c1', name: 'Pantry', ok: true }] });
      expect(readFileSync(h.path('SOUL.md'), 'utf8')).toBe('A tidy cook.\n');
    } finally { await w.routes?.stop(); await w.f.close(); }
  });

  it('pushes over a child\'s SOUL.md that is a link, and never puts what it led to back after a failed write', async () => {
    const { w, h } = await family();
    try {
      const original = w.provider.execShell.bind(w.provider);
      // The child's AGENTS.md write fails, so the SOUL.md written before it would go back as it was.
      onShell(w.provider, async (ref, script, opts) => !script.includes(AGENT_HOME) ? original(ref, script, opts)
        : /pantry\/agent\/AGENTS\.md"?\.tmp-/.test(script) && script.includes('mv -fT') ? { code: 1, stdout: '', stderr: 'disk full' } : h.run(script));
      h.linkOut('SOUL.md');
      writeFileSync(h.path('AGENTS.md'), '# Pantry rules\n');
      const res = await push(w);
      // The push's write replaced the link; what it led to never became the child's SOUL.md.
      expect(lstatSync(h.path('SOUL.md')).isSymbolicLink()).toBe(false);
      expect(readFileSync(h.path('SOUL.md'), 'utf8')).toBe('A tidy cook.\n');
      h.settingsUntouched();
      expect(res.json()).toEqual({ pushed: 0, results: [{ id: 'c1', name: 'Pantry', ok: false,
        error: 'write failed, and SOUL.md could not be put back: restore the pre-params snapshot' }] });
      expect(readFileSync(h.path('AGENTS.md'), 'utf8')).toBe('# Pantry rules\n');
      expect(w.store.listSnapshots('c1').flatMap((s) => Object.values(w.store.getSnapshot('c1', s.id)!.files))).not.toContain(ELSEWHERE);
    } finally { await w.routes?.stop(); await w.f.close(); }
  });

  it('Apply values refuses while the live AGENTS.md is a link, a hard link or a folder, says what to do, and changes nothing', async () => {
    const w = await makeWorld();
    try {
      const id = await seedRunningAgent(w);
      const h = home(w.store.getAgent(id)!.slug);
      const notes = join(dir, 'home', '.openclaw', 'notes.md');
      writeFileSync(notes, NOT_ITS_SECTIONS);
      const original = w.provider.execShell.bind(w.provider);
      onShell(w.provider, async (ref, script, opts) => script.includes(AGENT_HOME) ? h.run(script) : original(ref, script, opts));
      w.store.setAgentParameters(id, [{ key: 'style', label: 'Style', type: 'text', required: false, target: 'soul' }]);
      w.store.setAgentParamState(id, { style: 'calm' }, { soul: 'A {{style}} cook.\n', agents: '# Rules, {{style}}\n' });
      writeFileSync(h.path('SOUL.md'), 'A calm cook.\n');
      const upload = "upload a file named AGENTS.md into the agent's workspace from its Files tab to put one in its place";
      const cases: Array<[string, () => void, string]> = [
        ['a link', () => symlinkSync('../../../notes.md', h.path('AGENTS.md')), `AGENTS.md is a link, which Apply values does not read — ${upload}, then apply the values again. Nothing was changed.`],
        ['a hard link', () => linkSync(notes, h.path('AGENTS.md')),
          `AGENTS.md is a hard link (a second name of another file), which Apply values does not read — ${upload}, then apply the values again. Nothing was changed.`],
        ['a folder', () => mkdirSync(h.path('AGENTS.md')),
          'AGENTS.md is a folder, which Apply values does not read — ask the agent to move it aside, then apply the values again. Nothing was changed.'],
      ];
      for (const [what, make, words] of cases) {
        rmSync(h.path('AGENTS.md'), { recursive: true, force: true });
        make();
        const res = await w.f.inject({ method: 'PUT', url: `/v1/agents/${id}/params`, headers: as(), payload: { values: { style: 'loud' } } });
        // Still what it was: not written over with the sections of what it led to.
        expect(kindOf(h.path('AGENTS.md')), what).toBe(what);
        expect(res.statusCode, `${what}: ${res.body}`).toBe(400);
        expect(res.json().error, what).toBe(words);
        expect(readFileSync(h.path('SOUL.md'), 'utf8')).toBe('A calm cook.\n');
        expect(readFileSync(notes, 'utf8')).toBe(NOT_ITS_SECTIONS);
        expect(w.store.getAgent(id)!.paramValues).toEqual({ style: 'calm' });
        expect(w.store.listSnapshots(id)).toEqual([]);
      }
      // A file of its own in its place, and the values apply.
      rmSync(h.path('AGENTS.md'), { recursive: true });
      writeFileSync(h.path('AGENTS.md'), '# Rules, calm\n');
      const res = await w.f.inject({ method: 'PUT', url: `/v1/agents/${id}/params`, headers: as(), payload: { values: { style: 'loud' } } });
      expect(res.statusCode, res.body).toBe(200);
      expect([readFileSync(h.path('SOUL.md'), 'utf8'), readFileSync(h.path('AGENTS.md'), 'utf8')]).toEqual(['A loud cook.\n', '# Rules, loud\n']);
    } finally { await w.routes?.stop(); await w.f.close(); }
  });
});

describe('a restore, Finish and Revert move a folder named like a core file aside, never deleting it (HB-2058)', () => {
  /** A folder of the agent's at a core file's name, with a file in it. */
  const folderAt = (w: ReturnType<typeof diskWorld>, name: string) => {
    rmSync(w.path(name), { recursive: true, force: true });
    mkdirSync(w.path(name));
    writeFileSync(join(w.path(name), 'notes.md'), `the agent's ${name} notes (made up)\n`);
  };
  /** The dated names the folder at `name` was moved aside to; each still holds its file. */
  const asides = (w: ReturnType<typeof diskWorld>, name: string) => {
    const found = readdirSync(w.ws).filter((n) => n.startsWith(`${name}.aside-`));
    for (const n of found) {
      expect(n).toMatch(new RegExp(`^${name.replace('.', '\\.')}\\.aside-\\d{8}-\\d{6}(?:-[0-9a-f]{8})?$`));
      expect(readFileSync(join(w.ws, n, 'notes.md'), 'utf8')).toBe(`the agent's ${name} notes (made up)\n`);
    }
    return found;
  };
  /** The agent's timeline lines, as a restore logs them. */
  const timeline = (w: ReturnType<typeof diskWorld>) => {
    const lines: Array<[string, Record<string, unknown>]> = [];
    return { deps: { ...w.deps, log: (event: string, detail: Record<string, unknown>) => { lines.push([event, detail]); } }, lines };
  };

  it('a restore moves the folder aside and goes ahead, says so, and reverting to the copy taken before removes the file', async () => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'SOUL.md': 'A loud cook.\n' });
    folderAt(w, 'MEMORY.md');
    const t = timeline(w);
    const done = await restoreSnapshot(t.deps, 'a1', good.id);
    expect([w.read('SOUL.md'), w.read('AGENTS.md'), w.read('MEMORY.md')]).toEqual(Object.values(PLAIN));
    const [to, ...more] = asides(w, 'MEMORY.md');
    expect(more).toEqual([]);
    expect(done.movedAside).toEqual([{ name: 'MEMORY.md', to }]);
    expect(w.store.listOperations(['a1'])[0]).toMatchObject({ status: 'succeeded',
      outcome: `Restored its files from "calm". MEMORY.md was a folder: moved aside to ${to}, not deleted; the copy taken before leaves it out, so reverting to it removes MEMORY.md.` });
    const said = t.lines.find(([event]) => event === 'snapshot.moved_aside');
    expect(said?.[1]).toEqual({ agentId: 'a1', name: 'MEMORY.md', to });
    expect(eventLabel('snapshot.moved_aside', said![1])).toBe(`MEMORY.md was a folder: a restore moved it aside to ${to}, not deleted`);
    // The copy taken before names the folder it left out.
    const safety = w.store.getSnapshot('a1', done.safetySnapshotId!)!;
    expect(safety.label).toBe('before restoring calm — MEMORY.md was a folder, not kept');
    expect(safety.files).toEqual({ 'SOUL.md': 'A loud cook.\n', 'AGENTS.md': '# Rules\n' });

    // Reverting to it removes MEMORY.md; the folder stays where it was moved.
    await restoreSnapshot(w.deps, 'a1', safety.id);
    expect(w.read('SOUL.md')).toBe('A loud cook.\n');
    expect(w.gone('MEMORY.md')).toBe(true);
    expect(asides(w, 'MEMORY.md')).toEqual([to]);
  });

  it('moves aside a folder the snapshot has no file for, one made after the copy taken before, and a second one of the same name', async () => {
    // One second for both restores below, so the second finds the dated name taken.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-23T10:15:00Z'));
    onTestFinished(() => { vi.useRealTimers(); });
    const w = diskWorld();
    w.write({ 'SOUL.md': 'A calm cook.\n', 'AGENTS.md': '# Rules\n' });
    const noMemory = await captureSnapshot(w.deps, 'a1', { label: 'no memory yet' });
    folderAt(w, 'MEMORY.md');
    // The agent makes SOUL.md a folder between the safety copy's read and the restore's writes.
    setStepHookForTests((_op, key) => { if (key === 'safety-taken') folderAt(w, 'SOUL.md'); });
    const done = await restoreSnapshot(w.deps, 'a1', noMemory.id);
    setStepHookForTests(undefined);
    expect(w.read('SOUL.md')).toBe('A calm cook.\n');
    expect(w.gone('MEMORY.md')).toBe(true);
    const [soulAside] = asides(w, 'SOUL.md');
    const [memoryAside] = asides(w, 'MEMORY.md');
    expect([soulAside, memoryAside]).toEqual(['SOUL.md.aside-20261223-101500', 'MEMORY.md.aside-20261223-101500']);
    expect(done.movedAside).toEqual([{ name: 'SOUL.md', to: soulAside }, { name: 'MEMORY.md', to: memoryAside }]);
    // The safety copy holds SOUL.md as it was read, so reverting to it writes that back: only MEMORY.md is "removed".
    expect(w.store.listOperations(['a1'])[0]!.outcome).toBe(`Restored its files from "no memory yet". SOUL.md was a folder: moved aside to ${soulAside}, not deleted.` +
      ` MEMORY.md was a folder: moved aside to ${memoryAside}, not deleted; the copy taken before leaves it out, so reverting to it removes MEMORY.md.`);
    // Again, within the same second: the dated name is taken, so it gets an end of its own, and both stay.
    folderAt(w, 'MEMORY.md');
    const again = await restoreSnapshot(w.deps, 'a1', noMemory.id);
    expect(w.gone('MEMORY.md')).toBe(true);
    const both = asides(w, 'MEMORY.md').sort();
    expect(both).toHaveLength(2);
    expect(both[0]).toBe(memoryAside);
    expect(both[1]).toMatch(/^MEMORY\.md\.aside-20261223-101500-[0-9a-f]{8}$/);
    expect(again.movedAside).toEqual([{ name: 'MEMORY.md', to: both[1] }]);
  });

  it('with a link and a folder at once: the link is replaced, the folder moved aside, and the copy taken before names both', async () => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.linkOut('SOUL.md');
    folderAt(w, 'AGENTS.md');
    const done = await restoreSnapshot(w.deps, 'a1', good.id);
    expect(w.isLink('SOUL.md')).toBe(false);
    w.settingsUntouched();
    expect([w.read('SOUL.md'), w.read('AGENTS.md'), w.read('MEMORY.md')]).toEqual(Object.values(PLAIN));
    const [to] = asides(w, 'AGENTS.md');
    const safety = w.store.getSnapshot('a1', done.safetySnapshotId!)!;
    expect(safety.label).toBe('before restoring calm — SOUL.md was a link, not kept; AGENTS.md was a folder, not kept');
    expect(safety.files).toEqual({ 'MEMORY.md': '# Memory\n' });
    expect(w.store.listOperations(['a1'])[0]!.outcome).toBe('Restored its files from "calm". SOUL.md was a link; the copy taken before leaves it out, so reverting to it removes SOUL.md.' +
      ` AGENTS.md was a folder: moved aside to ${to}, not deleted; the copy taken before leaves it out, so reverting to it removes AGENTS.md.`);
    expect(w.stored()).not.toContain(ELSEWHERE);
    // Reverting to that copy removes both files; the folder stays aside and the link does not come back.
    await restoreSnapshot(w.deps, 'a1', safety.id);
    expect([w.gone('SOUL.md'), w.gone('AGENTS.md'), w.read('MEMORY.md')]).toEqual([true, true, '# Memory\n']);
    expect(asides(w, 'AGENTS.md')).toEqual([to]);
  });

  it.each([['finish', 'RUNNING'], ['revert', 'RUNNING'], ['finish', 'STOPPED'], ['revert', 'STOPPED']] as const)('a held restore\'s %s, the agent %s, moves aside a folder made since, and replaces a link to a folder', async (action, state) => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'SOUL.md': 'A loud cook.\n', 'AGENTS.md': '# Loud rules\n', 'MEMORY.md': '# Loud memory\n' });
    // Cut off after its first file, SOUL.md.
    setStepHookForTests((_op, key) => { if (key === 'file-written') throw new SimulatedCrash(); });
    await expect(restoreSnapshot(w.deps, 'a1', good.id)).rejects.toBeInstanceOf(SimulatedCrash);
    setStepHookForTests(undefined);
    // Meanwhile the agent makes AGENTS.md a folder, and MEMORY.md a link to a folder of its home.
    folderAt(w, 'AGENTS.md');
    rmSync(w.path('MEMORY.md'));
    mkdirSync(join(w.ws, 'drafts'));
    symlinkSync('drafts', w.path('MEMORY.md'));
    // Stopped, its files are written, looked at and moved by one-shots on its volume (its container cannot run them).
    if (state === 'STOPPED') w.store.setAgentState('a1', 'STOPPED');
    const t = timeline(w);
    const opId = w.store.listOperations(['a1'])[0]!.id;
    await recoverSnapshotRestore({ ...t.deps }, opId, action);
    const [to] = asides(w, 'AGENTS.md');
    expect(to).toBeDefined();
    expect(w.isLink('MEMORY.md')).toBe(false);
    expect(readdirSync(join(w.ws, 'drafts'))).toEqual([]);
    expect([w.read('SOUL.md'), w.read('AGENTS.md'), w.read('MEMORY.md')])
      .toEqual(action === 'finish' ? Object.values(PLAIN) : ['A loud cook.\n', '# Loud rules\n', '# Loud memory\n']);
    expect(w.store.getOperation(opId)!.outcome).toBe(action === 'finish'
      ? `Restored its files from "calm". AGENTS.md was a folder: moved aside to ${to}, not deleted.`
      : `Reverted its files to how they were before restoring "calm". AGENTS.md was a folder: moved aside to ${to}, not deleted.`);
    expect(t.lines.filter(([event]) => event === 'snapshot.moved_aside').map(([, d]) => d)).toEqual([{ agentId: 'a1', name: 'AGENTS.md', to }]);
  });

  it('leaves a link already at the dated name as it is, dangling or to a folder: the folder gets a name of its own', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-23T10:15:00Z'));
    onTestFinished(() => { vi.useRealTimers(); });
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    // The name a restore in this second would move MEMORY.md's folder to, taken by the agent's link.
    const dated = join(w.ws, 'MEMORY.md.aside-20261223-101500');
    mkdirSync(join(w.ws, 'drafts'));
    writeFileSync(join(w.ws, 'drafts', 'draft.md'), 'a draft (made up)\n');
    const seen: string[] = [];
    for (const target of ['nowhere', 'drafts']) {
      rmSync(dated, { force: true });
      symlinkSync(target, dated);
      folderAt(w, 'MEMORY.md');
      const done = await restoreSnapshot(w.deps, 'a1', good.id);
      expect(w.read('MEMORY.md')).toBe(PLAIN['MEMORY.md']);
      expect(lstatSync(dated).isSymbolicLink()).toBe(true);
      expect(readlinkSync(dated)).toBe(target);
      expect(readdirSync(join(w.ws, 'drafts'))).toEqual(['draft.md']);
      const [moved, ...more] = done.movedAside ?? [];
      expect(more).toEqual([]);
      expect(moved?.to).toMatch(/^MEMORY\.md\.aside-20261223-101500-[0-9a-f]{8}$/);
      expect(readFileSync(join(w.ws, moved!.to, 'notes.md'), 'utf8')).toBe("the agent's MEMORY.md notes (made up)\n");
      seen.push(moved!.to);
    }
    expect(new Set(seen).size).toBe(2);
  });

  it('a restore that moved a folder aside and then failed says both, and is recorded as failed, not as one that changed nothing', async () => {
    const w = diskWorld();
    // MEMORY.md alone, so it is the restore's first file: nothing is restored before it fails.
    w.write({ 'MEMORY.md': '# Memory\n' });
    const memoryOnly = await captureSnapshot(w.deps, 'a1', { label: 'memory only' });
    w.write({ 'SOUL.md': 'A loud cook.\n' });
    folderAt(w, 'MEMORY.md');
    // The disk fills once the folder is moved: MEMORY.md's write after the move fails.
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    let writes = 0;
    onShell(w.deps.provider, async (ref, script, opts) => /MEMORY\.md"?\.tmp-/.test(script) && ++writes === 2
      ? { code: 1, stdout: '', stderr: 'No space left on device (made up)' } : run(ref, script, opts));
    const err = await restoreSnapshot(w.deps, 'a1', memoryOnly.id).catch((e) => e);
    expect(writes).toBe(2);
    expect(err).toBeInstanceOf(SnapshotError);
    const [to, ...more] = asides(w, 'MEMORY.md');
    expect(more).toEqual([]);
    expect(w.gone('MEMORY.md')).toBe(true);
    expect(w.read('SOUL.md')).toBe('A loud cook.\n');
    const op = w.store.listOperations(['a1'])[0]!;
    const safety = w.store.getSnapshot('a1', op.params.safetySnapshotId as string)!;
    const said = `Couldn't write MEMORY.md: No space left on device (made up) MEMORY.md was a folder: moved aside to ${to}, not deleted.` +
      ` The snapshot "${safety.label}" (${safety.id}) holds how its files were.`;
    expect(err.userMessage).toBe(said);
    expect(op).toMatchObject({ status: 'failed', outcome: said });
    expect(said).not.toContain('Nothing was changed');
  });

  it('says once, with its start, why a folder could not be moved aside', async () => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    folderAt(w, 'MEMORY.md');
    // mv names both folders in full: here the agent filled the dated name in the race.
    const ws = '/home/node/.openclaw/agents/kitchen/agent';
    const mv = `mv: cannot move '${ws}/MEMORY.md' to '${ws}/MEMORY.md.aside-20261223-101500': Directory not empty`;
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    onShell(w.deps.provider, async (ref, script, opts) => script.includes('.aside-') ? { code: 5, stdout: '', stderr: mv } : run(ref, script, opts));
    const err = await restoreSnapshot(w.deps, 'a1', good.id).catch((e) => e);
    expect(err).toBeInstanceOf(SnapshotError);
    expect(err.userMessage.startsWith("MEMORY.md is a folder, and it could not be moved aside: mv: cannot move 'MEMORY.md' to 'MEMORY.md.aside-20261223-101500': Directory not empty " +
      'SOUL.md, AGENTS.md were already restored.')).toBe(true);
    expect(statSync(w.path('MEMORY.md')).isDirectory()).toBe(true);
  });

  it('a restore cut off between moving a folder aside and writing its file is held, naming the move, not taken for one that changed nothing', async () => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'AGENTS.md': '# Loud rules\n', 'MEMORY.md': '# Loud memory\n' });
    // SOUL.md, the restore's first file, is a folder; the restart comes once it is moved (and that recorded),
    // as its file is written: the second write of SOUL.md, after the one the folder refused.
    folderAt(w, 'SOUL.md');
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    let writes = 0;
    onShell(w.deps.provider, async (ref, script, opts) => {
      if (/SOUL\.md"?\.tmp-/.test(script) && ++writes === 2) throw new SimulatedCrash();
      return run(ref, script, opts);
    });
    await expect(restoreSnapshot(w.deps, 'a1', good.id)).rejects.toBeInstanceOf(SimulatedCrash);
    onShell(w.deps.provider, run);
    const [to] = asides(w, 'SOUL.md');
    expect(to).toBeDefined();
    expect(w.gone('SOUL.md')).toBe(true);
    const opId = w.store.listOperations(['a1'])[0]!.id;
    await resumeSnapshotRestore(w.deps, opId);
    expect(w.store.getOperation(opId)).toMatchObject({ status: 'held',
      outcome: `Restoring "calm" was interrupted by a restart after it moved a folder aside, before its files were written. SOUL.md was a folder: moved aside to ${to}, not deleted.` });
    // Finished, its outcome still says where the folder went.
    await recoverSnapshotRestore(w.deps, opId, 'finish');
    expect([w.read('SOUL.md'), w.read('AGENTS.md'), w.read('MEMORY.md')]).toEqual(Object.values(PLAIN));
    expect(w.store.getOperation(opId)).toMatchObject({ status: 'succeeded', outcome: `Restored its files from "calm". SOUL.md was a folder: moved aside to ${to}, not deleted.` });
    expect(asides(w, 'SOUL.md')).toEqual([to]);
  });

  it('a restore cut off as its move of a folder answered, before anything after it was recorded, is held naming the move (HB-2062)', async () => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'AGENTS.md': '# Loud rules\n', 'MEMORY.md': '# Loud memory\n' });
    folderAt(w, 'SOUL.md');
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    // The restart comes as the move's answer is on its way back: the folder is at its dated name, and nothing
    // the restore does once it hears that (its record of the move, its timeline line) has happened.
    onShell(w.deps.provider, async (ref, script, opts) => {
      if (!script.includes('.aside-')) return run(ref, script, opts);
      await run(ref, script, opts);
      throw new SimulatedCrash();
    });
    await expect(restoreSnapshot(w.deps, 'a1', good.id)).rejects.toBeInstanceOf(SimulatedCrash);
    onShell(w.deps.provider, run);
    const [to, ...more] = asides(w, 'SOUL.md');
    expect(more).toEqual([]);
    expect(w.gone('SOUL.md')).toBe(true);
    const opId = w.store.listOperations(['a1'])[0]!.id;
    await resumeSnapshotRestore(w.deps, opId);
    // Not "nothing was changed": the copy taken before left the folder out, so the files match it, but the folder moved.
    expect(w.store.getOperation(opId)).toMatchObject({ status: 'held',
      outcome: `Restoring "calm" was interrupted by a restart after it moved a folder aside, before its files were written. SOUL.md was a folder: moved aside to ${to}, not deleted.` });
    // Finished, its outcome still says where the folder went.
    await recoverSnapshotRestore(w.deps, opId, 'finish');
    expect([w.read('SOUL.md'), w.read('AGENTS.md'), w.read('MEMORY.md')]).toEqual(Object.values(PLAIN));
    expect(w.store.getOperation(opId)).toMatchObject({ status: 'succeeded', outcome: `Restored its files from "calm". SOUL.md was a folder: moved aside to ${to}, not deleted.` });
    expect(asides(w, 'SOUL.md')).toEqual([to]);
  });

  it('names the very name a folder went to when the dated one was taken and the restart came as the move answered (HB-2062)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-23T10:15:00Z'));
    onTestFinished(() => { vi.useRealTimers(); });
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'AGENTS.md': '# Loud rules\n', 'MEMORY.md': '# Loud memory\n' });
    folderAt(w, 'SOUL.md');
    // The dated name is taken (an earlier move this second), so the folder goes to a name of its own.
    const taken = 'SOUL.md.aside-20261223-101500';
    mkdirSync(join(w.ws, taken));
    writeFileSync(join(w.ws, taken, 'notes.md'), "the agent's SOUL.md notes (made up)\n");
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    onShell(w.deps.provider, async (ref, script, opts) => {
      const res = await run(ref, script, opts);
      if (script.includes('.aside-') && w.gone('SOUL.md')) throw new SimulatedCrash();
      return res;
    });
    await expect(restoreSnapshot(w.deps, 'a1', good.id)).rejects.toBeInstanceOf(SimulatedCrash);
    onShell(w.deps.provider, run);
    const [to, ...more] = asides(w, 'SOUL.md').filter((n) => n !== taken);
    expect(more).toEqual([]);
    expect(to).toMatch(/^SOUL\.md\.aside-20261223-101500-[0-9a-f]{8}$/);
    const opId = w.store.listOperations(['a1'])[0]!.id;
    await resumeSnapshotRestore(w.deps, opId);
    expect(w.store.getOperation(opId)).toMatchObject({ status: 'held',
      outcome: `Restoring "calm" was interrupted by a restart after it moved a folder aside, before its files were written. SOUL.md was a folder: moved aside to ${to}, not deleted.` });
  });

  it('a restore cut off before its move of a folder ran does not say the folder was moved (HB-2062)', async () => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'AGENTS.md': '# Loud rules\n', 'MEMORY.md': '# Loud memory\n' });
    folderAt(w, 'SOUL.md');
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    onShell(w.deps.provider, async (ref, script, opts) => {
      if (script.includes('.aside-')) throw new SimulatedCrash();
      return run(ref, script, opts);
    });
    await expect(restoreSnapshot(w.deps, 'a1', good.id)).rejects.toBeInstanceOf(SimulatedCrash);
    onShell(w.deps.provider, run);
    expect(statSync(w.path('SOUL.md')).isDirectory()).toBe(true);
    const opId = w.store.listOperations(['a1'])[0]!.id;
    await resumeSnapshotRestore(w.deps, opId);
    expect(w.store.getOperation(opId)).toMatchObject({ status: 'held',
      outcome: 'Restoring "calm" was interrupted by a restart part-way through its files, so they are a mix of before and after.' });
    // Finished, it moves the folder now, and says only that move.
    await recoverSnapshotRestore(w.deps, opId, 'finish');
    const [to, ...more] = asides(w, 'SOUL.md');
    expect(more).toEqual([]);
    expect(w.store.getOperation(opId)!.outcome).toBe(`Restored its files from "calm". SOUL.md was a folder: moved aside to ${to}, not deleted.`);
  });

  it('a restore cut off as it looked for a folder after a write that failed with none there does not say a folder was moved (HB-2062)', async () => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'SOUL.md': 'A loud cook.\n', 'AGENTS.md': '# Loud rules\n', 'MEMORY.md': '# Loud memory\n' });
    // SOUL.md is a plain file; its write fails for another reason (the disk is full), and the restart
    // comes once the look for a folder in the way, the next call, has answered.
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    let failed = false;
    onShell(w.deps.provider, async (ref, script, opts) => {
      if (!failed && /SOUL\.md"?\.tmp-/.test(script)) { failed = true; return { code: 1, stdout: '', stderr: 'No space left on device (made up)' }; }
      if (!failed) return run(ref, script, opts);
      await run(ref, script, opts);
      throw new SimulatedCrash();
    });
    await expect(restoreSnapshot(w.deps, 'a1', good.id)).rejects.toBeInstanceOf(SimulatedCrash);
    onShell(w.deps.provider, run);
    expect(asides(w, 'SOUL.md')).toEqual([]);
    const opId = w.store.listOperations(['a1'])[0]!.id;
    await resumeSnapshotRestore(w.deps, opId);
    const op = w.store.getOperation(opId)!;
    expect(op.outcome).not.toContain('moved aside');
    expect(op).toMatchObject({ status: 'rolled_back', outcome: 'The restore of "calm" was interrupted by a restart before any file was written — nothing was changed.' });
  });

  /** A restore whose SOUL.md is a folder, cut off as its move of it answered: the folder is at its new name, nothing after recorded. */
  async function cutOffAsMoved(w: ReturnType<typeof diskWorld>) {
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'AGENTS.md': '# Loud rules\n', 'MEMORY.md': '# Loud memory\n' });
    folderAt(w, 'SOUL.md');
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    onShell(w.deps.provider, async (ref, script, opts) => {
      if (!script.includes('mv -T')) return run(ref, script, opts);
      await run(ref, script, opts);
      throw new SimulatedCrash();
    });
    await expect(restoreSnapshot(w.deps, 'a1', good.id)).rejects.toBeInstanceOf(SimulatedCrash);
    onShell(w.deps.provider, run);
    const [to, ...more] = asides(w, 'SOUL.md');
    expect(more).toEqual([]);
    return { to: to!, run, opId: w.store.listOperations(['a1'])[0]!.id };
  }
  /** The look at where the folder was to go fails (its machine not answering), or answers. */
  const lookFails = (w: ReturnType<typeof diskWorld>, run: ReturnType<typeof diskWorld>['deps']['provider']['execShell']) =>
    onShell(w.deps.provider, async (ref, script, opts) => script.includes('printf there')
      ? { code: 1, stdout: '', stderr: 'not answering (made up)' } : run(ref, script, opts));
  const unsure = (to: string) => ` SOUL.md was a folder it was moving aside to ${to} as the restart came: if it is not at SOUL.md, it is there, not deleted.`;

  it('names the move for sure though another core file is a link the restore had not replaced yet (HB-2062)', async () => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'AGENTS.md': '# Loud rules\n' });
    w.linkOut('MEMORY.md');
    folderAt(w, 'SOUL.md');
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    onShell(w.deps.provider, async (ref, script, opts) => {
      if (!script.includes('mv -T')) return run(ref, script, opts);
      await run(ref, script, opts);
      throw new SimulatedCrash();
    });
    await expect(restoreSnapshot(w.deps, 'a1', good.id)).rejects.toBeInstanceOf(SimulatedCrash);
    onShell(w.deps.provider, run);
    const [to] = asides(w, 'SOUL.md');
    expect(w.isLink('MEMORY.md')).toBe(true);
    const opId = w.store.listOperations(['a1'])[0]!.id;
    await resumeSnapshotRestore(w.deps, opId);
    // The link makes the files unreadable as a set (a mix), not the move unsure.
    expect(w.store.getOperation(opId)).toMatchObject({ status: 'held',
      outcome: `Restoring "calm" was interrupted by a restart part-way through its files, so they are a mix of before and after. SOUL.md was a folder: moved aside to ${to}, not deleted.` });
  });

  it('does not say a folder was moved that went some other way before the move ran (HB-2062)', async () => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'AGENTS.md': '# Loud rules\n', 'MEMORY.md': '# Loud memory\n' });
    folderAt(w, 'SOUL.md');
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    // Recorded as about to move; the agent removes its folder, and the restart comes before the move runs.
    onShell(w.deps.provider, async (ref, script, opts) => {
      if (!script.includes('mv -T')) return run(ref, script, opts);
      rmSync(w.path('SOUL.md'), { recursive: true });
      throw new SimulatedCrash();
    });
    await expect(restoreSnapshot(w.deps, 'a1', good.id)).rejects.toBeInstanceOf(SimulatedCrash);
    onShell(w.deps.provider, run);
    const opId = w.store.listOperations(['a1'])[0]!.id;
    expect(w.store.getOperation(opId)!.params.movingAside).toMatchObject({ name: 'SOUL.md' });
    await resumeSnapshotRestore(w.deps, opId);
    expect(asides(w, 'SOUL.md')).toEqual([]);
    const op = w.store.getOperation(opId)!;
    expect(op.outcome).not.toContain('moved aside');
    expect(op).toMatchObject({ status: 'rolled_back', outcome: 'The restore of "calm" was interrupted by a restart before any file was written — nothing was changed.' });
    expect(op.params.movingAside).toBeUndefined();
  });

  it('says where the folder may be when it cannot look, and Finish, looking again, says it still (HB-2062)', async () => {
    const w = diskWorld();
    const { to, run, opId } = await cutOffAsMoved(w);
    lookFails(w, run);
    await resumeSnapshotRestore(w.deps, opId);
    expect(w.store.getOperation(opId)).toMatchObject({ status: 'held',
      outcome: `Restoring "calm" was interrupted by a restart as it moved a folder aside, before its files were written.${unsure(to)}` });
    // Finish, still unable to look: its outcome carries the same words, not silence.
    await recoverSnapshotRestore(w.deps, opId, 'finish');
    expect([w.read('SOUL.md'), w.read('AGENTS.md'), w.read('MEMORY.md')]).toEqual(Object.values(PLAIN));
    expect(w.store.getOperation(opId)).toMatchObject({ status: 'succeeded', outcome: `Restored its files from "calm".${unsure(to)}` });
    expect(asides(w, 'SOUL.md')).toEqual([to]);
  });

  it('Revert, able to look where Resume could not, names the move for sure (HB-2062)', async () => {
    const w = diskWorld();
    const { to, run, opId } = await cutOffAsMoved(w);
    lookFails(w, run);
    await resumeSnapshotRestore(w.deps, opId);
    expect(w.store.getOperation(opId)!.outcome).toContain(unsure(to));
    onShell(w.deps.provider, run);
    await recoverSnapshotRestore(w.deps, opId, 'revert');
    expect(w.store.getOperation(opId)).toMatchObject({ status: 'rolled_back',
      outcome: `Reverted its files to how they were before restoring "calm". SOUL.md was a folder: moved aside to ${to}, not deleted.` });
  });

  it('a Finish that moved a folder aside and then failed says the move in its answer', async () => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'SOUL.md': 'A loud cook.\n', 'AGENTS.md': '# Loud rules\n', 'MEMORY.md': '# Loud memory\n' });
    setStepHookForTests((_op, key) => { if (key === 'file-written') throw new SimulatedCrash(); });
    await expect(restoreSnapshot(w.deps, 'a1', good.id)).rejects.toBeInstanceOf(SimulatedCrash);
    setStepHookForTests(undefined);
    // Meanwhile AGENTS.md became a folder; the disk fills before MEMORY.md is written.
    folderAt(w, 'AGENTS.md');
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    onShell(w.deps.provider, async (ref, script, opts) => /MEMORY\.md"?\.tmp-/.test(script)
      ? { code: 1, stdout: '', stderr: 'No space left on device (made up)' } : run(ref, script, opts));
    const opId = w.store.listOperations(['a1'])[0]!.id;
    const err = await recoverSnapshotRestore(w.deps, opId, 'finish').catch((e) => e);
    const [to] = asides(w, 'AGENTS.md');
    expect(err).toBeInstanceOf(SnapshotError);
    expect(err.userMessage).toBe(`Couldn't write MEMORY.md: No space left on device (made up) AGENTS.md was a folder: moved aside to ${to}, not deleted.`);
    expect(w.read('AGENTS.md')).toBe('# Rules\n');
  });

  // A socket fails to open with ENXIO, not as a fifo does (wave 10's release review).
  const SPECIAL = {
    fifo: (at: string) => execFileSync('mkfifo', [at]),
    socket: (at: string) => execFileSync('python3', ['-I', '-c', 'import os,socket,sys; os.chdir(os.path.dirname(sys.argv[1])); socket.socket(socket.AF_UNIX).bind(os.path.basename(sys.argv[1]))', at]),
  } as const;
  it.each(Object.keys(SPECIAL) as (keyof typeof SPECIAL)[])('a %s named like a core file no longer stops a restore: the copy taken before names it, and the write replaces it', async (kind) => {
    const w = diskWorld();
    w.write(PLAIN);
    const good = await captureSnapshot(w.deps, 'a1', { label: 'calm' });
    w.write({ 'SOUL.md': 'A loud cook.\n' });
    const fifoAt = (name: string) => { rmSync(w.path(name), { force: true }); SPECIAL[kind](w.path(name)); expect(lstatSync(w.path(name)).isFile()).toBe(false); };
    fifoAt('MEMORY.md');
    const done = await restoreSnapshot(w.deps, 'a1', good.id);
    expect([w.read('SOUL.md'), w.read('AGENTS.md'), w.read('MEMORY.md')]).toEqual(Object.values(PLAIN));
    expect(lstatSync(w.path('MEMORY.md')).isFile()).toBe(true);
    expect(done.movedAside).toBeUndefined();
    const safety = w.store.getSnapshot('a1', done.safetySnapshotId!)!;
    expect(safety.label).toBe('before restoring calm — MEMORY.md was not a plain file, not kept');
    expect(safety.files).toEqual({ 'SOUL.md': 'A loud cook.\n', 'AGENTS.md': '# Rules\n' });
    expect(w.store.listOperations(['a1'])[0]).toMatchObject({ status: 'succeeded',
      outcome: 'Restored its files from "calm". MEMORY.md was not a plain file; the copy taken before leaves it out, so reverting to it removes MEMORY.md.' });
    // Restoring a snapshot that has no MEMORY.md takes a fifo there away.
    fifoAt('MEMORY.md');
    await restoreSnapshot(w.deps, 'a1', safety.id);
    expect(w.read('SOUL.md')).toBe('A loud cook.\n');
    expect(w.gone('MEMORY.md')).toBe(true);
    // A snapshot by hand leaves one out too, and names it (HB-2062).
    fifoAt('MEMORY.md');
    expect(await captureSnapshot(w.deps, 'a1')).toMatchObject({ label: 'manual snapshot — MEMORY.md was not a plain file, not kept', files: ['SOUL.md', 'AGENTS.md'], others: ['MEMORY.md'] });
  });
});

describe("a master's first Apply values and a push of a master with no layer never take in a hard link's text, and say so (HB-2062)", () => {
  const upload = "upload a file named AGENTS.md into the agent's workspace from its Files tab to put one in its place";
  it('Apply values refuses in the words it gives any agent, stores nothing, and goes ahead once a file of its own is there', async () => {
    const w = await makeWorld();
    try {
      const id = await seedRunningAgent(w);
      const h = home(w.store.getAgent(id)!.slug);
      const original = w.provider.execShell.bind(w.provider);
      onShell(w.provider, async (ref, script, opts) => script.includes(AGENT_HOME) ? h.run(script) : original(ref, script, opts));
      // A master: its fields authored here, no layer yet, its live files carrying their {{placeholders}}.
      w.store.setAgentParameters(id, [{ key: 'style', label: 'Style', type: 'text', required: false, target: 'soul' }]);
      writeFileSync(h.path('SOUL.md'), 'A {{style}} cook.\n');
      linkSync(h.settings, h.path('AGENTS.md'));
      const apply = () => w.f.inject({ method: 'PUT', url: `/v1/agents/${id}/params`, headers: as(), payload: { values: { style: 'loud' } } });
      const res = await apply();
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error).toBe(`AGENTS.md is a hard link (a second name of another file), which Apply values does not read — ${upload}, then apply the values again. Nothing was changed.`);
      // Nothing stored or written: no layer (a layer without AGENTS.md was never seeded again), no values, no snapshot.
      expect(w.store.getAgent(id)!.paramFiles).toBeUndefined();
      expect(w.store.getAgent(id)!.paramValues ?? null).toBeNull();
      expect(w.store.listSnapshots(id)).toEqual([]);
      expect(readFileSync(h.path('SOUL.md'), 'utf8')).toBe('A {{style}} cook.\n');
      expect(lstatSync(h.path('AGENTS.md')).nlink).toBe(2);
      h.settingsUntouched();
      expect(res.body).not.toContain('gateway settings');
      // A link out of the workspace is refused the same way, where it was read as missing before.
      rmSync(h.path('AGENTS.md'));
      h.linkOut('AGENTS.md');
      const linked = await apply();
      expect(linked.statusCode, linked.body).toBe(400);
      expect(linked.json().error).toBe(`AGENTS.md is a link, which Apply values does not read — ${upload}, then apply the values again. Nothing was changed.`);
      expect(w.store.getAgent(id)!.paramFiles).toBeUndefined();
      // A file of its own in its place, as the words say: its layer holds AGENTS.md too.
      rmSync(h.path('AGENTS.md'));
      writeFileSync(h.path('AGENTS.md'), '# Rules, {{style}}\n');
      const done = await apply();
      expect(done.statusCode, done.body).toBe(200);
      expect(w.store.getAgent(id)!.paramFiles).toMatchObject({ soul: 'A {{style}} cook.\n', agents: '# Rules, {{style}}\n' });
      expect(readFileSync(h.path('SOUL.md'), 'utf8')).toBe('A loud cook.\n');
    } finally { await w.routes?.stop(); await w.f.close(); }
  });

  it('a push of a master with no layer refuses while its AGENTS.md is a hard link, and changes nothing of a child', async () => {
    const w = await makeWorld();
    try {
      await seedRunningAgent(w, { id: 'm1', slug: 'kitchen' });
      await seedRunningAgent(w, { id: 'c1', slug: 'pantry', name: 'Pantry', accountId: 'pantrybot' });
      w.store.setAgentParent('c1', 'm1');
      const h = home('kitchen');
      const original = w.provider.execShell.bind(w.provider);
      const scripts: string[] = [];
      onShell(w.provider, async (ref, script, opts) => { scripts.push(script); return script.includes('/agents/kitchen/') ? h.run(script) : original(ref, script, opts); });
      writeFileSync(h.path('SOUL.md'), 'A tidy cook.\n');
      linkSync(h.settings, h.path('AGENTS.md'));
      const res = await w.f.inject({ method: 'POST', url: '/v1/agents/m1/push-definition', headers: as() });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error).toBe(`The master's AGENTS.md is a hard link (a second name of another file), which a push does not read — ${upload}, then push again. Nothing was changed.`);
      expect(scripts.filter((x) => x.includes('/agents/pantry/'))).toEqual([]);
      expect(w.store.listSnapshots('c1')).toEqual([]);
      h.settingsUntouched();
    } finally { await w.routes?.stop(); await w.f.close(); }
  });
});

describe('the AGENTS.md docs sync never reads through a link, and leaves one as it is (HB-2061)', () => {
  /** The data-sources sync and the memory budget's own, with their timeline lines. */
  const syncs = (w: ReturnType<typeof diskWorld>) => {
    const lines: Array<[string, Record<string, unknown>]> = [];
    const log = (event: string, detail: Record<string, unknown>) => { lines.push([event, detail]); };
    const deps = { store: w.store, provider: w.deps.provider };
    return {
      lines,
      docs: () => syncDataSourceDocs(deps, 'a1', 'mock://a1', log),
      budget: () => syncMemoryBudget(deps, 'a1', 'mock://a1', log),
      install: () => syncInstallDocs(deps, 'a1', 'mock://a1', log),
      said: (event: string) => lines.filter(([e]) => e === event).map(([, d]) => d),
    };
  };
  const upload = "upload a file named AGENTS.md into the agent's workspace from its Files tab to put one in its place";
  const aside = 'ask the agent to move it aside';
  const KINDS: Record<string, { make: (w: ReturnType<typeof diskWorld>) => void; kind: string; words: string; fix: string }> = {
    link: { make: (w) => w.linkOut('AGENTS.md'), kind: 'link', words: 'a link', fix: upload },
    'hard link': { make: (w) => linkSync(w.settings, w.path('AGENTS.md')), kind: 'hardlink', words: 'a hard link (a second name of another file)', fix: upload },
    'link to a folder': { make: (w) => { mkdirSync(join(w.ws, 'drafts'), { recursive: true }); symlinkSync('drafts', w.path('AGENTS.md')); }, kind: 'link-folder', words: 'a link to a folder', fix: aside },
    folder: { make: (w) => mkdirSync(w.path('AGENTS.md')), kind: 'folder', words: 'a folder', fix: aside },
    fifo: { make: (w) => execFileSync('mkfifo', [w.path('AGENTS.md')]), kind: 'other', words: 'not a plain file', fix: upload },
    // Of two-byte characters: counted as characters it is half as long, and would be written back without its end.
    'file past 512 KB': { make: (w) => writeFileSync(w.path('AGENTS.md'), `${'é'.repeat(256 * 1024)}x`), kind: 'large', words: 'larger than 512 KB', fix: 'ask the agent to shorten it' },
    // Not read at all: reading it whole first failed for the budget's sync, with nothing said.
    'file of 3 GB': { make: (w) => { writeFileSync(w.path('AGENTS.md'), ''); truncateSync(w.path('AGENTS.md'), 3 * 1024 ** 3); }, kind: 'large', words: 'larger than 512 KB', fix: 'ask the agent to shorten it' },
  };

  it.each(Object.keys(KINDS))('leaves an AGENTS.md that is a %s as it is, reads nothing through it, and says so once', async (what) => {
    const w = diskWorld();
    w.write({ 'SOUL.md': 'A calm cook.\n' });
    const c = KINDS[what]!;
    c.make(w);
    const before = lstatSync(w.path('AGENTS.md'));
    const s = syncs(w);
    // Done, as far as it goes: a sync owed is not owed for ever. The budget was not told.
    expect(await s.docs()).toBe(true);
    expect(await s.budget()).toBe('failed');
    // The entry as it was: not replaced, nothing written through it, nothing left beside it.
    const after = lstatSync(w.path('AGENTS.md'));
    expect([after.ino, after.mode, after.nlink, after.size, after.mtimeMs]).toEqual([before.ino, before.mode, before.nlink, before.size, before.mtimeMs]);
    w.settingsUntouched();
    expect(readdirSync(w.ws).filter((n) => n.startsWith('AGENTS.md.'))).toEqual([]);
    expect(s.said('agentsmd.synced')).toEqual([]);
    expect(s.said('memory.budget_told')).toEqual([]);
    // Said on the agent, with what to do.
    expect(s.said('agentsmd.sync_skipped')).toEqual([{ agentId: 'a1', kind: c.kind }, { agentId: 'a1', kind: c.kind, heading: '## Memory budget' }]);
    const [docsLine, budgetLine] = s.said('agentsmd.sync_skipped');
    expect(eventLabel('agentsmd.sync_skipped', docsLine!)).toBe(`AGENTS.md is ${c.words}, which Hatchabot does not read, so the sections it keeps there ` +
      `(data sources, memory, operator, Google accounts, peers) were not brought up to date, and nothing of it was changed — ${c.fix}, then rebuild the agent`);
    // At every start, wake and Hatchabot start, not only for a new cap: no "new" in it.
    expect(eventLabel('agentsmd.sync_skipped', budgetLine!)).toBe(`AGENTS.md is ${c.words}, which Hatchabot does not read, so its memory budget ` +
      `could not be checked or written there, and nothing of it was changed — ${c.fix}, then rebuild the agent`);
    // Once: the next syncs (a rebuild, a start, a change of its sources) say nothing more while it stays so.
    expect(await s.docs()).toBe(true);
    expect(await s.budget()).toBe('failed');
    expect(s.said('agentsmd.sync_skipped')).toHaveLength(2);
    // A file of its own in its place, as the words say: the sections are written into it.
    rmSync(w.path('AGENTS.md'), { recursive: true, force: true });
    writeFileSync(w.path('AGENTS.md'), '# Rules of the kitchen\n');
    expect(await s.docs()).toBe(true);
    expect(lstatSync(w.path('AGENTS.md')).isFile()).toBe(true);
    expect(w.read('AGENTS.md')).toMatch(/^# Rules of the kitchen\n[\s\S]*## Memory budget/);
    expect(w.read('AGENTS.md')).not.toContain('gateway settings');
    expect(s.said('agentsmd.synced')).toHaveLength(1);
    // And made one again, it is said again.
    rmSync(w.path('AGENTS.md'));
    c.make(w);
    await s.docs();
    expect(s.said('agentsmd.sync_skipped')).toHaveLength(3);
    w.settingsUntouched();
    // What was said is kept for the agent's id, which the next case has too: said of none again.
    rmSync(w.path('AGENTS.md'), { recursive: true, force: true });
    writeFileSync(w.path('AGENTS.md'), '# Rules of the kitchen\n');
    await s.docs();
    await s.budget();
  });

  it('syncs a plain AGENTS.md as before: the sections written once, its own text kept, and the budget keeps every byte', async () => {
    const w = diskWorld();
    writeFileSync(w.path('AGENTS.md'), '# Rules of the kitchen\n\nCafé hours: seven to three (made up).\n');
    const s = syncs(w);
    expect(await s.docs()).toBe(true);
    const synced = w.read('AGENTS.md');
    expect(synced.startsWith('# Rules of the kitchen\n\nCafé hours: seven to three (made up).\n')).toBe(true);
    for (const heading of ['## Data sources', '## Memory policy', '## Memory budget']) expect(synced).toContain(heading);
    expect(s.said('agentsmd.synced')).toEqual([{ agentId: 'a1', sources: 0 }]);
    // Already current: not written again.
    const mtime = lstatSync(w.path('AGENTS.md')).mtimeMs;
    expect(await s.docs()).toBe(true);
    expect(lstatSync(w.path('AGENTS.md')).mtimeMs).toBe(mtime);
    expect(s.said('agentsmd.synced')).toHaveLength(1);
    expect(await s.budget()).toBe('current');
    // The budget's own sync reads bytes: one that is not UTF-8, outside its section, is written back as it was.
    const latin = Buffer.concat([Buffer.from('# Rules\n\nCaf'), Buffer.from([0xe9]), Buffer.from(' hours (made up).\n')]);
    writeFileSync(w.path('AGENTS.md'), latin);
    expect(await s.budget()).toBe('written');
    const told = readFileSync(w.path('AGENTS.md'));
    expect(told.subarray(0, latin.length).equals(latin)).toBe(true);
    expect(told.toString('latin1')).toContain('## Memory budget');
    expect(s.said('agentsmd.sync_skipped')).toEqual([]);
  });

  it('syncs a large AGENTS.md whole, past the cap of every other read, and leaves an empty one as it is', async () => {
    const w = diskWorld();
    // Above ~96 KB a write goes on stdin, through the volume: here, the same folder.
    w.deps.provider.writeToVolume = async (_ref, argv, input) => w.run(argv[2]!, input, argv.slice(3));
    const s = syncs(w);
    // Past 256 KiB: a sync writes the whole file back, so a read of a part of it would lose the rest.
    const line = 'The pantry shelves are sorted by the season they were filled in (made up).\n';
    const big = line.repeat(Math.ceil(300_000 / line.length));
    // The budget's own as bytes: one past 256 KiB is not UTF-8, and is written back as it was.
    const bytes = Buffer.concat([Buffer.from(big.slice(0, 270_000)), Buffer.from([0xe9]), Buffer.from(big.slice(270_000))]);
    writeFileSync(w.path('AGENTS.md'), bytes);
    expect(await s.budget()).toBe('written');
    const told = readFileSync(w.path('AGENTS.md'));
    expect(told.length).toBeGreaterThan(bytes.length);
    expect(told.subarray(0, bytes.length).equals(bytes)).toBe(true);
    expect(told.toString('latin1')).toContain('## Memory budget');
    // And the other sections' sync, as text.
    rmSync(w.path('AGENTS.md'));
    writeFileSync(w.path('AGENTS.md'), big);
    expect(await s.docs()).toBe(true);
    const synced = w.read('AGENTS.md');
    expect(synced.length).toBeGreaterThan(big.length);
    expect(synced.startsWith(big)).toBe(true);
    for (const heading of ['## Data sources', '## Memory policy', '## Memory budget']) expect(synced).toContain(heading);
    // An empty AGENTS.md is the seed's to fill: left as it is, by both.
    rmSync(w.path('AGENTS.md'));
    writeFileSync(w.path('AGENTS.md'), '');
    const before = lstatSync(w.path('AGENTS.md'));
    expect(await s.docs()).toBe(true);
    expect(await s.budget()).toBe('current');
    const after = lstatSync(w.path('AGENTS.md'));
    expect([after.ino, after.size, after.mtimeMs]).toEqual([before.ino, 0, before.mtimeMs]);
    expect(s.said('agentsmd.sync_skipped')).toEqual([]);
  });

  it('an AGENTS.md of 512 KB is still synced, its bytes as counted on disk', async () => {
    const w = diskWorld();
    w.deps.provider.writeToVolume = async (_ref, argv, input) => w.run(argv[2]!, input, argv.slice(3));
    const s = syncs(w);
    const full = `${'é'.repeat(256 * 1024 - 1)}\n\n`;
    expect(Buffer.byteLength(full)).toBe(512 * 1024);
    for (const sync of [() => s.budget(), () => s.docs()]) {
      writeFileSync(w.path('AGENTS.md'), full);
      await sync();
      expect(w.read('AGENTS.md').startsWith(full.trimEnd())).toBe(true);
      expect(w.read('AGENTS.md')).toContain('## Memory budget');
    }
    // Bytes that are not UTF-8 count as one each, not as the three of what stands for them.
    writeFileSync(w.path('AGENTS.md'), Buffer.alloc(200 * 1024, 0xe9));
    expect(await s.docs()).toBe(true);
    expect(s.said('agentsmd.sync_skipped')).toEqual([]);
  });

  it('lets others in after each section it writes: a long file read for them all in one piece held the server for seconds (HB-2162)', async () => {
    const w = diskWorld();
    writeFileSync(w.path('AGENTS.md'), '# Rules of the kitchen\n');
    let turns = 0, on = true;
    const turn = () => { turns++; if (on) setImmediate(turn); };
    setImmediate(turn);
    onTestFinished(() => { on = false; });
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    let read: number | undefined, next: number | undefined;
    onShell(w.deps.provider, async (ref, script, opts) => {
      if (read !== undefined) next ??= turns;
      const res = await run(ref, script, opts);
      if (script.includes("<<'HB_CORE_TEXT'")) read = turns;
      return res;
    });
    expect(await syncs(w).docs()).toBe(true);
    // Its data sources, memory policy and budget, operator, install notes and scheduled results, written before the next command.
    expect(next! - read!).toBeGreaterThanOrEqual(6);
  });

  it('an AGENTS.md that is there but cannot be read is read as none, as `cat` read it: nothing owed for ever, nothing written', async () => {
    const w = diskWorld();
    writeFileSync(w.path('AGENTS.md'), '# Rules of the kitchen\n');
    const run = w.deps.provider.execShell.bind(w.deps.provider);
    // The checked read's exit 3: opened and refused (permissions, say).
    onShell(w.deps.provider, async (ref, script, opts) => script.includes("<<'HB_CORE_TEXT'") || script.includes("<<'HB_CORE_BASE64'")
      ? { code: 3, stdout: '', stderr: 'EACCES (made up)' } : run(ref, script, opts));
    const s = syncs(w);
    // True, not false: a sync owed (routes.ts syncDocsHeld) would stay owed at every start of Hatchabot.
    expect(await s.docs()).toBe(true);
    expect(await s.budget()).toBe('current');
    expect(w.read('AGENTS.md')).toBe('# Rules of the kitchen\n');
    expect(s.said('agentsmd.sync_skipped')).toEqual([]);
  });

  it('keeps the peers\' tool in step while AGENTS.md is a link, and takes it away once the grant is gone', async () => {
    const w = diskWorld();
    w.store.insertAgent({
      id: 'a2', ownerId: 'o', name: 'Garden', slug: 'garden', state: 'RUNNING',
      aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
    });
    w.store.setAgentPeers('a1', ['a2']);
    w.linkOut('AGENTS.md');
    const s = syncs(w);
    // The shell's own home ($HOME) here, as the container's is.
    const tool = join(dir, '.local', 'bin', 'call-agent');
    const manifest = join(dir, '.openclaw', 'peers.json');
    expect(await s.docs()).toBe(true);
    expect(statSync(tool).mode & 0o777).toBe(0o755);
    expect(JSON.parse(readFileSync(manifest, 'utf8'))).toEqual([{ name: 'Garden', id: 'a2' }]);
    expect(w.isLink('AGENTS.md')).toBe(true);
    w.settingsUntouched();
    w.store.setAgentPeers('a1', []);
    expect(await s.docs()).toBe(true);
    expect([existsSync(tool), existsSync(manifest)]).toEqual([false, false]);
    expect(w.isLink('AGENTS.md')).toBe(true);
  });

  describe('the install notes (syncInstallDocs) read AGENTS.md and TOOLS.md never through a link either', () => {
    const agentsWithNotes = `# Rules of the kitchen\n\n${installConventionsSection()}\n`;
    const toolsWithNotes = `# Kitchen tools\n\n- the scale (made up)\n\n${installConventionsSection()}\n`;

    it('take Hatchabot\'s old notes out of a plain TOOLS.md, as before', async () => {
      const w = diskWorld();
      writeFileSync(w.path('AGENTS.md'), agentsWithNotes);
      writeFileSync(w.path('TOOLS.md'), toolsWithNotes);
      const s = syncs(w);
      await s.install();
      expect(w.read('TOOLS.md')).toBe('# Kitchen tools\n\n- the scale (made up)\n');
      expect(s.said('installdocs.toolsmd_cleaned')).toEqual([{ agentId: 'a1', removed: false }]);
    });

    it('leave a TOOLS.md that is a link or a fifo as it is, at once, and say so', async () => {
      const w = diskWorld();
      writeFileSync(w.path('AGENTS.md'), agentsWithNotes);
      // What the link leads to holds Hatchabot's notes: `cat` read it, and wrote the rest back as a plain TOOLS.md.
      const elsewhere = join(dir, 'home', '.openclaw', 'tools-notes.md');
      writeFileSync(elsewhere, toolsWithNotes);
      symlinkSync('../../../tools-notes.md', w.path('TOOLS.md'));
      const s = syncs(w);
      await s.install();
      expect(lstatSync(w.path('TOOLS.md')).isSymbolicLink()).toBe(true);
      expect(readFileSync(elsewhere, 'utf8')).toBe(toolsWithNotes);
      expect(s.said('installdocs.skipped')).toEqual([{ agentId: 'a1', name: 'TOOLS.md', kind: 'link' }]);
      expect(eventLabel('installdocs.skipped', s.said('installdocs.skipped')[0]!)).toBe('TOOLS.md is a link, which Hatchabot does not read, so any old install notes ' +
        "in it were left as they are — upload a file named TOOLS.md into the agent's workspace from its Files tab to put one in its place");
      // Once, not at every rebuild.
      await s.install();
      expect(s.said('installdocs.skipped')).toHaveLength(1);
      // A fifo: `cat` waited on it until its call timed out, at every rebuild and setup.
      rmSync(w.path('TOOLS.md'));
      execFileSync('mkfifo', [w.path('TOOLS.md')]);
      await s.install();
      expect(s.said('installdocs.skipped')[1]).toEqual({ agentId: 'a1', name: 'TOOLS.md', kind: 'other' });
      // A plain one read again, and made too large: said again.
      rmSync(w.path('TOOLS.md'));
      writeFileSync(w.path('TOOLS.md'), '# Kitchen tools\n');
      await s.install();
      writeFileSync(w.path('TOOLS.md'), 'x'.repeat(512 * 1024 + 1));
      await s.install();
      await s.install();
      expect(s.said('installdocs.skipped').slice(2)).toEqual([{ agentId: 'a1', name: 'TOOLS.md', kind: 'large' }]);
      expect(s.said('installdocs.failed')).toEqual([]);
    });

    it('decide nothing by an AGENTS.md that is a link or a fifo, at once (the docs sync says so)', async () => {
      const w = diskWorld();
      writeFileSync(w.path('TOOLS.md'), toolsWithNotes);
      const elsewhere = join(dir, 'home', '.openclaw', 'rules-notes.md');
      writeFileSync(elsewhere, agentsWithNotes);
      symlinkSync('../../../rules-notes.md', w.path('AGENTS.md'));
      const s = syncs(w);
      await s.install();
      // Read through the link, its notes moved TOOLS.md's out; now nothing is decided by it.
      expect(w.read('TOOLS.md')).toBe(toolsWithNotes);
      rmSync(w.path('AGENTS.md'));
      execFileSync('mkfifo', [w.path('AGENTS.md')]);
      await s.install();
      expect(w.read('TOOLS.md')).toBe(toolsWithNotes);
      expect(s.lines.filter(([e]) => e.startsWith('installdocs.'))).toEqual([]);
    });
  });
});

describe('automatic snapshots taken while a core file is left out keep the last copy of it (HB-2062)', () => {
  it('spares the newest snapshot that holds it past the twenty, until a later one holds it again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let t = Date.parse('2026-12-23T10:00:00Z');
    vi.setSystemTime(t);
    onTestFinished(() => { vi.useRealTimers(); });
    const w = diskWorld();
    const memory = '# Memory\n- the pantry key is under the blue jar (made up)\n';
    w.write({ ...PLAIN, 'MEMORY.md': memory });
    const holder = await autoSnapshot(w.deps, 'a1', 'pre-edit');
    // The agent makes MEMORY.md a folder; its edits go on, each with an automatic snapshot that leaves it out.
    rmSync(w.path('MEMORY.md'));
    mkdirSync(w.path('MEMORY.md'));
    for (let n = 0; n < AUTO_KEEP + 3; n++) {
      vi.setSystemTime(t += 1000);
      w.write({ 'SOUL.md': `A cook, edit ${n}.\n` });
      expect((await autoSnapshot(w.deps, 'a1', 'pre-edit'))?.folders).toEqual(['MEMORY.md']);
    }
    const kept = w.store.listSnapshots('a1').map((x) => x.id);
    expect(kept).toHaveLength(AUTO_KEEP + 1);
    expect(kept).toContain(holder!.id);
    expect(w.stored()).toContain(memory);
    // A file again, and held by a newer snapshot: the old one ages out as any other.
    rmSync(w.path('MEMORY.md'), { recursive: true });
    writeFileSync(w.path('MEMORY.md'), '# Memory\n');
    vi.setSystemTime(t += 1000);
    await autoSnapshot(w.deps, 'a1', 'pre-edit');
    expect(w.store.listSnapshots('a1').map((x) => x.id)).not.toContain(holder!.id);
    expect(w.store.listSnapshots('a1')).toHaveLength(AUTO_KEEP);
  });
});

describe('an adopted workspace whose AGENTS.md and CLAUDE.md are two names of one file comes in as files of its own (HB-2062)', () => {
  // The extract runs in an alpine one-shot: busybox's tools. Here too where there is a busybox; GNU's always.
  const busybox = ['/usr/bin/busybox', '/bin/busybox'].find((p) => existsSync(p));
  const extract = (w: ReturnType<typeof diskWorld>, archive: Buffer, tools: 'gnu' | 'busybox') => {
    const script = putPath(workspaceExtractScript(`${AGENT_HOME}/.openclaw/agents/kitchen/agent`), AGENT_HOME, join(dir, 'home'));
    if (tools === 'gnu') return execFileSync('bash', ['-c', script], { ...w.shell, input: archive, encoding: 'utf8' });
    mkdirSync(join(dir, 'busybox'));
    const bb = fixtureBin(join(dir, 'busybox'));
    for (const tool of ['sh', 'tar', 'gzip', 'stat', 'cp', 'mv', 'realpath', 'mkdir', 'rm', 'cat']) symlinkSync(busybox!, join(bb, tool));
    return execFileSync(join(bb, 'sh'), ['-c', script], { cwd: dir, env: scriptEnv(dir, bb, { TMPDIR: dir }), timeout: 10_000, input: archive, encoding: 'utf8' });
  };

  it.each([['GNU tools', 'gnu'], ['busybox tools', 'busybox']] as const)('with %s: each name a file of its own, a link the agent made left as it is, and the docs sync writes AGENTS.md', async (_what, tools) => {
    if (tools === 'busybox' && !busybox) return;
    const w = diskWorld();
    // The workspace as it was on the host, and its archive as a tar that keeps hard links makes it
    // (a Mac's bsdtar; GNU tar without --hard-dereference does the same).
    const from = join(dir, 'hand');
    mkdirSync(join(from, 'memory'), { recursive: true });
    writeFileSync(join(from, 'AGENTS.md'), '# Rules of the kitchen (made up)\n');
    linkSync(join(from, 'AGENTS.md'), join(from, 'CLAUDE.md'));
    writeFileSync(join(from, 'SOUL.md'), 'A calm cook.\n');
    writeFileSync(join(from, 'memory', '2026-12-01.md'), '- the oven runs hot (made up)\n');
    linkSync(join(from, 'memory', '2026-12-01.md'), join(from, 'memory', 'oven.md'));
    const archive = execFileSync('tar', ['cz', '-C', from, 'AGENTS.md', 'CLAUDE.md', 'SOUL.md', 'memory/2026-12-01.md', 'memory/oven.md'], w.shell);
    expect(execFileSync('tar', ['tvz'], { ...w.shell, input: archive, encoding: 'utf8' }).split('\n').filter((l) => l.startsWith('h'))).toHaveLength(2);
    // A pair the agent linked in its workspace itself, not the archive's: left as it is.
    writeFileSync(w.path('notes.md'), 'kitchen notes (made up)\n');
    linkSync(w.path('notes.md'), w.path('notes-again.md'));
    extract(w, archive, tools);
    for (const [name, text] of [['AGENTS.md', '# Rules of the kitchen (made up)\n'], ['CLAUDE.md', '# Rules of the kitchen (made up)\n'],
      ['memory/2026-12-01.md', '- the oven runs hot (made up)\n'], ['memory/oven.md', '- the oven runs hot (made up)\n'], ['SOUL.md', 'A calm cook.\n']] as const) {
      expect(lstatSync(w.path(name)).nlink, name).toBe(1);
      expect(w.read(name), name).toBe(text);
    }
    expect(lstatSync(w.path('notes.md')).nlink).toBe(2);
    // Nothing left behind: no copy half made, no list of names.
    expect(readdirSync(w.ws).filter((n) => n.includes('.hb-own-'))).toEqual([]);
    expect(readdirSync(dir).filter((n) => n.startsWith('hb-import-names'))).toEqual([]);
    // So the docs sync writes AGENTS.md, as main's next sync did (it replaced the name), and CLAUDE.md keeps its text.
    const lines: string[] = [];
    expect(await syncDataSourceDocs({ store: w.store, provider: w.deps.provider }, 'a1', 'mock://a1', (e) => { lines.push(e); })).toBe(true);
    expect(w.read('AGENTS.md')).toMatch(/^# Rules of the kitchen \(made up\)\n[\s\S]*## Data sources/);
    expect(w.read('CLAUDE.md')).toBe('# Rules of the kitchen (made up)\n');
    expect(lines).toContain('agentsmd.synced');
    expect(lines).not.toContain('agentsmd.sync_skipped');
  });
});
