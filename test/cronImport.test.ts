import { putPath, readerHome, readerOptions, shellWord } from './helpers/scriptEnv.js';
import { provisionRunning } from './helpers/provisionRunning.js';
import { afterAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  cronAddArgs,
  readOpenclawCrons,
  readOpenclawCronStore,
  openclawAgentIdForWorkspace,
  migrateCrons,
  pathPattern,
  selfPathReplacements,
  applyReplacements,
  rewriteWorkspaceFiles,
  type SkippedWorkspaceFile,
  sourceTaskFingerprint,
} from '../src/orchestrator/transfer/cronImport.js';
import { WORKSPACE_DIR_TEMPLATE } from '../src/openclaw/configWriter.js';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { createTaskSweeps } from '../src/orchestrator/schedules/sweeps.js';
import { retargetImplicitCrons } from '../src/orchestrator/schedules/crons.js';

/** A carried record's fingerprint, for the copy it names (HB-1200). */
const carriedFp = (copyId: string) => expect.stringMatching(new RegExp(`^1:[0-9a-f]{16}:${copyId}$`));

describe('cronAddArgs', () => {
  it('maps a cron-schedule agentTurn job to a disabled `cron add`', () => {
    const args = cronAddArgs(
      {
        name: 'Daily Portfolio Import',
        description: 'imports the portfolio',
        scheduleKind: 'cron',
        scheduleExpr: '30 8 * * *',
        scheduleTz: 'America/Toronto',
        payloadKind: 'agentTurn',
        payloadMessage: 'Import the portfolio.',
      },
      'stock-watcher',
    );
    expect(args).toEqual([
      'cron', 'add', '--agent', 'stock-watcher', '--disabled',
      '--name', 'Daily Portfolio Import',
      '--description', 'imports the portfolio',
      '--cron', '30 8 * * *', '--tz', 'America/Toronto',
      '--message', 'Import the portfolio.',
    ]);
  });

  it('carries the source delivery route (isolated + announce → the same telegram chat)', () => {
    // Without this, adopt dropped delivery and the cron announced to "last"
    // (no route → fail-closed, or the isolated agent's reply leaking to the owner).
    const args = cronAddArgs(
      {
        name: 'Board check', scheduleKind: 'cron', scheduleExpr: '0 9 * * *',
        payloadKind: 'agentTurn', payloadMessage: 'scan',
        sessionTarget: 'isolated', deliveryMode: 'announce',
        deliveryChannel: 'telegram', deliveryTo: 'telegram:10001',
      },
      'hoa-helper',
    );
    expect(args).toContain('--session'); expect(args).toContain('isolated');
    expect(args).toContain('--announce');
    expect(args).toContain('--channel'); expect(args).toContain('telegram');
    // The telegram: prefix is stripped — --to wants the bare chat id.
    expect(args).toContain('--to'); expect(args).toContain('10001');
    expect(args).not.toContain('telegram:10001');
  });

  it('maps every/command and returns null for an unrepresentable schedule', () => {
    expect(cronAddArgs({ scheduleKind: 'every', everyMs: 3_600_000, payloadKind: 'command', payloadMessage: 'backup.sh' }, 'a')).toEqual([
      'cron', 'add', '--agent', 'a', '--disabled', '--every', '1h', '--command', 'backup.sh',
    ]);
    expect(cronAddArgs({ scheduleKind: 'every', everyMs: 90_000, payloadKind: 'agentTurn', payloadMessage: 'hi' }, 'a')).toContain('90s');
    expect(cronAddArgs({ scheduleKind: 'cron', payloadKind: 'agentTurn' }, 'a')).toBeNull(); // no expr
  });
});

describe('self-path rewriting', () => {
  const entry = {
    id: 'tech',
    workspace: '/home/u/.openclaw/workspace-tech',
    agentDir: '/home/u/.openclaw/agents/tech/agent',
  };
  const container = '/home/node/.openclaw/agents/tech-2/agent';

  it('maps both source paths to the container, longest first', () => {
    const pairs = selfPathReplacements(entry, 'tech-2');
    // agentDir is longer than workspace → rewritten first, so a nested match
    // never gets half-rewritten by the parent.
    expect(pairs[0]).toEqual([entry.agentDir, container]);
    expect(pairs).toContainEqual([entry.workspace, container]);
  });

  it('applyReplacements rewrites references in text, leaving the rest alone', () => {
    const pairs = selfPathReplacements(entry, 'tech-2');
    const msg = `Read ${entry.workspace}/memory/today.md and keep /home/u/taxes untouched.`;
    expect(applyReplacements(msg, pairs)).toBe(
      `Read ${container}/memory/today.md and keep /home/u/taxes untouched.`,
    );
    expect(applyReplacements(undefined, pairs)).toBeUndefined();
  });

  it('rewriteWorkspaceFiles runs a container node pass with the pairs, and no-ops on empty', async () => {
    const provider = new MockProvider();
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'tech-2', workspace: { files: {}, configPatch: { agentId: 'tech-2', authMode: 'api-key' } }, env: {} });
    const pairs = selfPathReplacements(entry, 'tech-2');
    const r = await rewriteWorkspaceFiles({ provider }, runtimeRef, 'tech-2', pairs);
    expect(r.rewrote).toBe(true);
    const shell = provider.execLog.map((a) => a.join(' ')).find((s) => s.includes('node -e'));
    expect(shell).toContain('/home/node/.openclaw/agents/tech-2/agent'); // WSDIR
    expect(shell).toContain(JSON.stringify(pathPattern(entry.agentDir)).slice(1, -1)); // pair present in PAIRS json
    // empty pairs → nothing issued
    provider.execLog.length = 0;
    expect((await rewriteWorkspaceFiles({ provider }, runtimeRef, 'tech-2', [])).rewrote).toBe(false);
    expect(provider.execLog.length).toBe(0);
  });

  // Review 2026-10-22: A11, A12, A35.
  it('a ~/ path is rewritten as written and as its absolute form; a +, @, % or = sibling is another folder', () => {
    const to = WORKSPACE_DIR_TEMPLATE.replace('{slug}', 'agent-2');
    const pairs = selfPathReplacements({ id: 'agent', workspace: '~/work' }, 'agent-2', '/home/u');
    const text = 'See ~/work/a.md and /home/u/work/b.md, not /home/u/work+archive/c.md, /home/u/work@old or /home/u/work=2.';
    expect(applyReplacements(text, pairs)).toBe(`See ${to}/a.md and ${to}/b.md, not /home/u/work+archive/c.md, /home/u/work@old or /home/u/work=2.`);
  });

  it('a path after = is still rewritten: it ends a setting, not a name', () => {
    const to = WORKSPACE_DIR_TEMPLATE.replace('{slug}', 'agent-2');
    const pairs = selfPathReplacements({ id: 'agent', workspace: '/home/u/work' }, 'agent-2', '/home/u');
    expect(applyReplacements('WS=/home/u/work python3 a.py --dir=/home/u/work/notes', pairs))
      .toBe(`WS=${to} python3 a.py --dir=${to}/notes`);
  });

  it('records both apostrophe-containing paths with the same rewrite operation', async () => {
    const provider = new MockProvider();
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'agent-2', workspace: { files: {}, configPatch: { agentId: 'agent-2', authMode: 'api-key' } }, env: {} });
    for (const workspace of ["/data/owner's workspace", "/data/team's workspace"]) {
      const pairs = selfPathReplacements({ id: 'agent', workspace }, 'agent-2');
      expect(await rewriteWorkspaceFiles({ provider }, runtimeRef, 'agent-2', pairs)).toEqual({ rewrote: true });
    }
    const script = provider.execLog.at(-1)![1]!;
    const rest = script.slice(script.indexOf("' WSDIR="));
    for (const invalid of ['[42]', '[[".*","new folder"]]']) {
      expect((await provider.execShell(runtimeRef, "PAIRS='" + invalid + rest)).code).toBe(1);
    }
  });

  it('an apostrophe in the source path is quoted for the shell, not a reason to skip the files', async () => {
    const src = { id: 'agent', workspace: "/data/owner's workspace" };
    const pairs = selfPathReplacements(src, 'agent-2');
    const provider = new MockProvider();
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'agent-2', workspace: { files: {}, configPatch: { agentId: 'agent-2', authMode: 'api-key' } }, env: {} });
    expect((await rewriteWorkspaceFiles({ provider }, runtimeRef, 'agent-2', pairs)).rewrote).toBe(true);
    const shell = provider.execLog.map((a) => a.join(' ')).find((s) => s.includes('node -e'))!;
    // The command as the container's shell runs it, with WSDIR pointed at a temp folder.
    const dir = readerHome("acl-rw-owner's ");
    try {
      writeFileSync(join(dir, 'MEMORY.md'), "Notes in /data/owner's workspace/notes.md.");
      const wsdir = WORKSPACE_DIR_TEMPLATE.replace('{slug}', 'agent-2');
      const cmd = putPath(shell.replace(/^.*?PAIRS=/, 'PAIRS='), `WSDIR='${wsdir}'`, 'WSDIR=' + shellWord(dir));
      execFileSync('/bin/sh', ['-c', putPath(cmd, ' node -e ', ' ' + shellWord(process.execPath) + ' -e ')], readerOptions(dir));
      expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toBe(`Notes in ${wsdir}/notes.md.`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rewrites only whole paths, never a sibling that starts the same (#80)', async () => {
    const src = { id: 'agent', workspace: '/source/agent' };
    const pairs = selfPathReplacements(src, 'agent-2');
    const to = WORKSPACE_DIR_TEMPLATE.replace('{slug}', 'agent-2');
    const text = 'Read /source/agent/notes.md, /source/agent-two/x.md, /source/agent.bak and /old/source/agent. Done in /source/agent.';
    const want = `Read ${to}/notes.md, /source/agent-two/x.md, /source/agent.bak and /old/source/agent. Done in ${to}.`;
    expect(applyReplacements(text, pairs)).toBe(want);

    // The same rule inside the container: run the command's node script on a real folder.
    const provider = new MockProvider();
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'agent-2', workspace: { files: {}, configPatch: { agentId: 'agent-2', authMode: 'api-key' } }, env: {} });
    await rewriteWorkspaceFiles({ provider }, runtimeRef, 'agent-2', pairs);
    const shell = provider.execLog.map((a) => a.join(' ')).find((s) => s.includes('node -e'))!;
    const json = /PAIRS='([^']*)'/.exec(shell)![1]!;
    const script = /node -e '([^']*)'/.exec(shell)![1]!;
    const dir = mkdtempSync(join(tmpdir(), 'acl-rw-'));
    try {
      writeFileSync(join(dir, 'MEMORY.md'), text);
      execFileSync(process.execPath, ['-e', script], { env: { PAIRS: json, WSDIR: dir } });
      expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toBe(want);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  /** The node pass the re-point sends into the container, and its patterns, to run here on a folder of its own. */
  const rewritePass = async () => {
    const pairs = selfPathReplacements({ id: 'agent', workspace: '/source/agent' }, 'agent-2');
    const provider = new MockProvider();
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'agent-2', workspace: { files: {}, configPatch: { agentId: 'agent-2', authMode: 'api-key' } }, env: {} });
    await rewriteWorkspaceFiles({ provider }, runtimeRef, 'agent-2', pairs);
    const shell = provider.execLog.map((a) => a.join(' ')).find((s) => s.includes('node -e'))!;
    return { json: /PAIRS='([^']*)'/.exec(shell)![1]!, script: /node -e '([^']*)'/.exec(shell)![1]!, to: WORKSPACE_DIR_TEMPLATE.replace('{slug}', 'agent-2') };
  };

  // HB-0629: the agent reads its files while the pass runs; one written in
  // place could be read cut short (emptied, then filled).
  it('replaces each file it changes whole, through a file of its own, keeping its mode; a link to a file in the workspace is written through', async () => {
    const { json, script, to } = await rewritePass();
    const dir = mkdtempSync(join(tmpdir(), 'acl-rw-'));
    try {
      mkdirSync(join(dir, 'memory'));
      writeFileSync(join(dir, 'SOUL.md'), 'Read /source/agent/notes.md.');
      chmodSync(join(dir, 'SOUL.md'), 0o640);
      writeFileSync(join(dir, 'memory', 'day.md'), 'Kept in /source/agent/memory.');
      writeFileSync(join(dir, 'AGENTS.md'), 'Nothing to re-point here.');
      writeFileSync(join(dir, 'USER.md'), 'Read-only, in /source/agent/user.');
      chmodSync(join(dir, 'USER.md'), 0o444);
      // A file in the workspace the walk does not read by its own name, and a link to it that it does.
      mkdirSync(join(dir, 'shared'));
      writeFileSync(join(dir, 'shared', 'tools.notes'), 'Shared from /source/agent/shared.');
      symlinkSync(join('shared', 'tools.notes'), join(dir, 'TOOLS.md'));
      const ino = (p: string) => statSync(p).ino;
      const before = { soul: ino(join(dir, 'SOUL.md')), day: ino(join(dir, 'memory', 'day.md')), agents: ino(join(dir, 'AGENTS.md')), shared: ino(join(dir, 'shared', 'tools.notes')) };
      execFileSync(process.execPath, ['-e', script], { env: { PAIRS: json, WSDIR: dir } });
      expect(readFileSync(join(dir, 'SOUL.md'), 'utf8')).toBe(`Read ${to}/notes.md.`);
      expect(readFileSync(join(dir, 'memory', 'day.md'), 'utf8')).toBe(`Kept in ${to}/memory.`);
      // Replaced by a new file renamed over it, not written into: a reader has the old one or the new one.
      expect(ino(join(dir, 'SOUL.md'))).not.toBe(before.soul);
      expect(ino(join(dir, 'memory', 'day.md'))).not.toBe(before.day);
      expect(statSync(join(dir, 'SOUL.md')).mode & 0o777).toBe(0o640);
      expect(statSync(join(dir, 'SOUL.md')).uid).toBe(process.getuid!());
      // A read-only file is replaced too, and stays read-only: its folder decides.
      expect(readFileSync(join(dir, 'USER.md'), 'utf8')).toBe(`Read-only, in ${to}/user.`);
      expect(statSync(join(dir, 'USER.md')).mode & 0o777).toBe(0o444);
      // One with nothing to change is left alone.
      expect(ino(join(dir, 'AGENTS.md'))).toBe(before.agents);
      // A link stays a link, and what it points at, in the workspace, is written as before.
      expect(lstatSync(join(dir, 'TOOLS.md')).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(dir, 'shared', 'tools.notes'), 'utf8')).toBe(`Shared from ${to}/shared.`);
      expect(ino(join(dir, 'shared', 'tools.notes'))).not.toBe(before.shared);
      // Nothing of its own is left behind.
      expect(readdirSync(dir).sort()).toEqual(['AGENTS.md', 'SOUL.md', 'TOOLS.md', 'USER.md', 'memory', 'shared']);
      expect(readdirSync(join(dir, 'memory'))).toEqual(['day.md']);
      expect(readdirSync(join(dir, 'shared'))).toEqual(['tools.notes']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // HB-1501: the adopt never copies a link, so one in the workspace is the
  // agent's own; what it points at outside the workspace is not the
  // workspace's to re-point.
  it('leaves a link to a file outside the workspace as it is, however it gets there, and writes through one that comes back in (HB-1501)', async () => {
    const { json, script, to } = await rewritePass();
    const base = mkdtempSync(join(tmpdir(), 'acl-rw-'));
    const dir = join(base, 'ws');
    const outside = join(base, 'elsewhere');
    try {
      mkdirSync(join(dir, 'memory'), { recursive: true });
      mkdirSync(outside);
      const text = 'Shared from /source/agent/shared.';
      writeFileSync(join(outside, 'shared.md'), text);
      writeFileSync(join(outside, 'notes.txt'), text);
      writeFileSync(join(outside, 'kept.json'), text);
      writeFileSync(join(dir, 'kept.notes'), text);
      // Outside, by its absolute path, by a relative one, and through a link in the workspace that leads out.
      symlinkSync(join(outside, 'shared.md'), join(dir, 'TOOLS.md'));
      symlinkSync(join('..', '..', 'elsewhere', 'notes.txt'), join(dir, 'memory', 'notes.txt'));
      symlinkSync(join(outside, 'kept.json'), join(dir, 'memory', 'out'));
      symlinkSync('out', join(dir, 'memory', 'chain.json'));
      // Out and back in: its real path is in the workspace.
      symlinkSync(join('..', 'ws', 'kept.notes'), join(outside, 'back'));
      symlinkSync(join(outside, 'back'), join(dir, 'BACK.md'));
      const ino = (p: string) => statSync(p).ino;
      const before = { shared: ino(join(outside, 'shared.md')), kept: ino(join(dir, 'kept.notes')) };
      // The workspace reached through a link of its own: its real path is what counts.
      symlinkSync(dir, join(base, 'ws-link'));
      execFileSync(process.execPath, ['-e', script], { env: { PAIRS: json, WSDIR: join(base, 'ws-link') } });
      for (const name of ['shared.md', 'notes.txt', 'kept.json']) expect(readFileSync(join(outside, name), 'utf8'), name).toBe(text);
      expect(ino(join(outside, 'shared.md'))).toBe(before.shared);
      for (const link of ['TOOLS.md', join('memory', 'notes.txt'), join('memory', 'chain.json'), 'BACK.md']) expect(lstatSync(join(dir, link)).isSymbolicLink(), link).toBe(true);
      expect(readFileSync(join(dir, 'kept.notes'), 'utf8')).toBe(`Shared from ${to}/shared.`);
      expect(ino(join(dir, 'kept.notes'))).not.toBe(before.kept);
      expect(readdirSync(dir).sort()).toEqual(['BACK.md', 'TOOLS.md', 'kept.notes', 'memory']);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('uses the checked target when the leaf now names an outside file (HB-1467)', async () => {
    const { json, script, to } = await rewritePass();
    const box = readerHome('acl-rw-');
    const workspace = join(box, 'workspace');
    try {
      mkdirSync(workspace);
      const target = join(workspace, 'original.notes'), outside = join(box, 'outside.notes');
      const link = join(workspace, 'TOOLS.md');
      writeFileSync(target, 'Read /source/agent/notes.md.');
      writeFileSync(outside, 'Keep /source/agent/outside.');
      symlinkSync(outside, link);
      const original = statSync(target).ino, externalInode = statSync(outside).ino;
      // Model the two instants without timing a filesystem race. The first
      // resolution supplies the earlier inside path. The fixture already has
      // the later leaf, and refuses any attempt to write through that alias.
      const hook = join(box, 'resolution.cjs');
      writeFileSync(hook, [
        'const fs = require("node:fs");',
        'const realpath = fs.realpathSync;',
        'let first = true;',
        'fs.realpathSync = (file, ...args) => {',
        '  if (file === process.env.ALIAS && first) { first = false; return process.env.CHECKED; }',
        '  return realpath(file, ...args);',
        '};',
        'for (const method of ["openSync", "writeFileSync", "renameSync"]) {',
        '  const original = fs[method];',
        '  fs[method] = (...args) => {',
        '    const dest = args[method === "renameSync" ? 1 : 0];',
        '    if (dest === process.env.ALIAS || dest === process.env.OUTSIDE) throw new Error("fixture refused outside access");',
        '    return original(...args);',
        '  };',
        '}',
      ].join('\n'));
      const stdout = execFileSync(process.execPath, ['-r', hook, '-e', script],
        readerOptions(box, { PAIRS: json, WSDIR: workspace, ALIAS: link, CHECKED: target, OUTSIDE: outside }));
      expect(stdout).toBe('');
      expect(readFileSync(target, 'utf8')).toBe(`Read ${to}/notes.md.`);
      expect(statSync(target).ino).not.toBe(original);
      expect(readFileSync(outside, 'utf8')).toBe('Keep /source/agent/outside.');
      expect(statSync(outside).ino).toBe(externalInode);
      expect(statSync(link).ino).toBe(externalInode);
    } finally { rmSync(box, { recursive: true, force: true }); }
  });

  it('keeps all hard links together when a workspace alias reaches their inode (HB-1467)', async () => {
    const { json, script, to } = await rewritePass();
    const dir = readerHome('acl-rw-links-');
    try {
      const target = join(dir, 'tools.notes'), backup = join(dir, 'tools.bak');
      writeFileSync(target, 'Read /source/agent/tools.');
      linkSync(target, backup);
      symlinkSync(target, join(dir, 'TOOLS.md'));
      const opts = readerOptions(dir, { PAIRS: json, WSDIR: dir });
      const hook = join(dir, 'changed-inode.cjs');
      writeFileSync(hook, [
        'const fs = require("fs"), stat = fs.fstatSync;',
        'fs.fstatSync = (fd, opts) => {',
        '  const st = stat(fd, opts);',
        '  if (opts?.bigint) st.ino += 1n;',
        '  return st;',
        '};',
      ].join('\n'));
      const skipped = execFileSync(process.execPath, ['-r', hook, '-e', script], opts);
      expect(JSON.parse(skipped)).toEqual([{ path: 'TOOLS.md', reason: 'target changed' }]);
      expect(readFileSync(backup, 'utf8')).toBe('Read /source/agent/tools.');
      execFileSync(process.execPath, ['-e', script], opts);
      expect(statSync(target).ino).toBe(statSync(backup).ino);
      expect(readFileSync(backup, 'utf8')).toBe(`Read ${to}/tools.`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(['partial write', 'backup full'])('keeps the original through both hard links after %s', async failure => {
    const { json, script } = await rewritePass();
    const dir = readerHome('hard-link-restore-');
    try {
      const file = join(dir, 'TOOLS.md'), alias = join(dir, 'tools.bak');
      const original = 'Read /source/agent/tools.';
      writeFileSync(file, original);
      linkSync(file, alias);
      const hook = join(dir, 'write-failure.cjs');
      writeFileSync(hook, `
        const fs = require("fs"), open = fs.openSync, write = fs.writeSync;
        let target;
        fs.openSync = (path, ...args) => {
          if (process.env.FAIL === "backup full" && String(path).includes(".hb-original-")) throw Object.assign(new Error(), { code: "ENOSPC" });
          const fd = open(path, ...args);
          if (path === process.env.TARGET && typeof args[0] === "number") target = fd;
          return fd;
        };
        fs.writeSync = (fd, buffer, offset, length, position) => {
          if (fd !== target || process.env.FAIL !== "partial write") return write(fd, buffer, offset, length, position);
          target = undefined;
          write(fd, Buffer.from("broken"), 0, 6, 0);
          throw Object.assign(new Error(), { code: "EIO" });
        };
      `);
      const result = execFileSync(process.execPath, ['-r', hook, '-e', script],
        readerOptions(dir, { PAIRS: json, WSDIR: dir, TARGET: file, FAIL: failure }));
      expect(JSON.parse(result)).toEqual([{ path: 'TOOLS.md', reason: failure === 'partial write' ? 'EIO' : 'ENOSPC' }]);
      expect(readFileSync(file, 'utf8')).toBe(original);
      expect(readFileSync(alias, 'utf8')).toBe(original);
      expect(statSync(alias).ino).toBe(statSync(file).ino);
      expect(readdirSync(dir).filter(name => name.startsWith('.hb-original-'))).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('reports a refused linked-file rename by name and continues the rewrite (HB-1467)', async () => {
    const { json, script, to } = await rewritePass();
    const dir = readerHome('acl-rw-refused-');
    try {
      const target = join(dir, 'tools.notes');
      writeFileSync(target, 'Read /source/agent/tools.');
      symlinkSync(target, join(dir, 'TOOLS.md'));
      writeFileSync(join(dir, 'SOUL.md'), 'Read /source/agent/soul.');
      const hook = join(dir, 'refused.cjs');
      writeFileSync(hook, 'const fs=require("fs"),rename=fs.renameSync; fs.renameSync=(a,b)=>{if(b===process.env.TARGET)throw Object.assign(new Error("refused"),{code:"EACCES"});rename(a,b)}');
      const stdout = execFileSync(process.execPath, ['-r', hook, '-e', script], readerOptions(dir, { PAIRS: json, WSDIR: dir, TARGET: target }));
      const provider = new MockProvider();
      const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'agent-2', workspace: { files: {}, configPatch: { agentId: 'agent-2', authMode: 'api-key' } }, env: {} });
      provider.shellAnswers.set('rewriteImportedPaths', { code: 0, stderr: '', stdout });
      const events: unknown[] = [];
      expect(await rewriteWorkspaceFiles({ provider, log: (name, detail) => events.push([name, detail]) }, runtimeRef, 'agent-2', [['/source/agent', to]]))
        .toEqual({ rewrote: false, skipped: [{ path: 'TOOLS.md', reason: 'EACCES' }] });
      expect(events).toContainEqual(['adopt.path_rewrite_skipped', { path: 'TOOLS.md', reason: 'EACCES' }]);
      expect(readFileSync(target, 'utf8')).toBe('Read /source/agent/tools.');
      expect(readFileSync(join(dir, 'SOUL.md'), 'utf8')).toBe(`Read ${to}/soul.`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.skipIf(process.getuid?.() === 0)('reports an unreadable folder and rewrites its readable sibling (HB-1951)', async () => {
    const { json, script, to } = await rewritePass();
    const dir = readerHome('acl-rw-folder-');
    const locked = join(dir, 'memory', 'locked');
    const note = join(dir, 'memory', 'notes.md');
    mkdirSync(locked, { recursive: true });
    try {
      symlinkSync('missing', join(dir, 'broken.md'));
      chmodSync(locked, 0o000);
      writeFileSync(note, 'Read /source/agent/notes.');
      const stdout = execFileSync(process.execPath, ['-e', script], readerOptions(dir, { PAIRS: json, WSDIR: dir }));
      expect(readFileSync(note, 'utf8')).toBe(`Read ${to}/notes.`);
      const skipped: SkippedWorkspaceFile[] = JSON.parse(stdout);
      expect(skipped.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
        { path: 'broken.md', reason: 'ENOENT' },
        { path: 'memory/locked', reason: 'EACCES' },
      ]);
    } finally {
      chmodSync(locked, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes the new file a killed pass left behind, and only that (HB-1467)', async () => {
    const { json, script, to } = await rewritePass();
    const dir = mkdtempSync(join(tmpdir(), 'acl-rw-'));
    try {
      mkdirSync(join(dir, 'memory'));
      writeFileSync(join(dir, 'SOUL.md'), 'Read /source/agent/notes.md.');
      // A pass killed between making its new file and renaming it over the old one.
      writeFileSync(join(dir, '.hb-0123456789ab'), 'Read /opt/half-writ');
      writeFileSync(join(dir, 'memory', '.hb-ba9876543210'), '');
      // Not one of its names: kept.
      writeFileSync(join(dir, '.hb-notes'), 'kept');
      writeFileSync(join(dir, '.hb-0123456789AB'), 'kept');
      mkdirSync(join(dir, '.hb-aaaaaaaaaaaa'));
      execFileSync(process.execPath, ['-e', script], { env: { PAIRS: json, WSDIR: dir } });
      expect(readFileSync(join(dir, 'SOUL.md'), 'utf8')).toBe(`Read ${to}/notes.md.`);
      expect(readdirSync(dir).sort()).toEqual(['.hb-0123456789AB', '.hb-aaaaaaaaaaaa', '.hb-notes', 'SOUL.md', 'memory']);
      expect(readdirSync(join(dir, 'memory'))).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('tries another name for its new file when the one it drew is taken, rather than leave the file as it was (HB-1467)', async () => {
    const { json, script, to } = await rewritePass();
    const dir = mkdtempSync(join(tmpdir(), 'acl-rw-'));
    const elsewhere = mkdtempSync(join(tmpdir(), 'acl-rw-pre-'));
    try {
      writeFileSync(join(dir, 'SOUL.md'), 'Read /source/agent/notes.md.');
      // The first name it draws is taken (by a folder: no pass removes that one).
      mkdirSync(join(dir, '.hb-abababababab'));
      const pre = join(elsewhere, 'draw.cjs');
      writeFileSync(pre, 'const c=require("crypto");const r=c.randomBytes;let n=0;c.randomBytes=(k)=>n++===0?Buffer.alloc(k,0xab):r(k);');
      execFileSync(process.execPath, ['-r', pre, '-e', script], { env: { PAIRS: json, WSDIR: dir } });
      expect(readFileSync(join(dir, 'SOUL.md'), 'utf8')).toBe(`Read ${to}/notes.md.`);
      expect(readdirSync(dir).sort()).toEqual(['.hb-abababababab', 'SOUL.md']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('writes in place, as before, a file with another hard link and one in a folder it cannot add a file to', async () => {
    const { json, script, to } = await rewritePass();
    const dir = mkdtempSync(join(tmpdir(), 'acl-rw-'));
    try {
      writeFileSync(join(dir, 'MEMORY.md'), 'Notes in /source/agent/notes.md.');
      linkSync(join(dir, 'MEMORY.md'), join(dir, 'MEMORY.bak'));
      mkdirSync(join(dir, 'locked'));
      writeFileSync(join(dir, 'locked', 'USER.md'), 'Lives in /source/agent/user.');
      chmodSync(join(dir, 'locked'), 0o555);
      execFileSync(process.execPath, ['-e', script], { env: { PAIRS: json, WSDIR: dir } });
      expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toBe(`Notes in ${to}/notes.md.`);
      expect(readFileSync(join(dir, 'MEMORY.bak'), 'utf8')).toBe(`Notes in ${to}/notes.md.`);   // still one file
      expect(readFileSync(join(dir, 'locked', 'USER.md'), 'utf8')).toBe(`Lives in ${to}/user.`);
      expect(readdirSync(join(dir, 'locked'))).toEqual(['USER.md']);
    } finally {
      chmodSync(join(dir, 'locked'), 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replaces a file whose name is near the longest a name can be: its new file is named apart from it', async () => {
    const { json, script, to } = await rewritePass();
    const dir = mkdtempSync(join(tmpdir(), 'acl-rw-'));
    try {
      const long = `${'n'.repeat(237)}.md`;   // 240 bytes, under the 255-byte limit
      writeFileSync(join(dir, long), 'Read /source/agent/notes.md.');
      const before = statSync(join(dir, long)).ino;
      execFileSync(process.execPath, ['-e', script], { env: { PAIRS: json, WSDIR: dir } });
      expect(readFileSync(join(dir, long), 'utf8')).toBe(`Read ${to}/notes.md.`);
      expect(statSync(join(dir, long)).ino).not.toBe(before);
      expect(readdirSync(dir)).toEqual([long]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a file as it was when its new file cannot be filled, synced or renamed (a full disk, a quota, an I/O error)', async () => {
    const { json, script } = await rewritePass();
    const dir = mkdtempSync(join(tmpdir(), 'acl-rw-'));
    const tools = mkdtempSync(join(tmpdir(), 'acl-rw-fs-'));
    try {
      // The first file to be written fails in its write, the next in its
      // sync, the next in its rename: made up here, in the pass's own fs.
      const failing = join(tools, 'failing.cjs');
      writeFileSync(failing, [
        'const fs = require("fs"); const n = { w: 0, s: 0, r: 0 };',
        'const no = (code) => Object.assign(new Error(code), { code });',
        'const { writeFileSync, fsyncSync, renameSync } = fs;',
        'fs.writeFileSync = (f, ...a) => { if (typeof f === "number" && ++n.w === 1) throw no("EDQUOT"); return writeFileSync(f, ...a); };',
        'fs.fsyncSync = (fd) => { if (++n.s === 1) throw no("ENOSPC"); return fsyncSync(fd); };',
        'fs.renameSync = (a, b) => { if (++n.r === 1) throw no("EIO"); return renameSync(a, b); };',
      ].join('\n'));
      const was: Record<string, string> = { 'SOUL.md': 'Read /source/agent/notes.md.', 'AGENTS.md': 'Keep /source/agent/rules.md.', 'MEMORY.md': 'Kept in /source/agent/memory.' };
      for (const [name, text] of Object.entries(was)) writeFileSync(join(dir, name), text);
      const ino = (name: string) => statSync(join(dir, name)).ino;
      const before = Object.fromEntries(Object.keys(was).map((n) => [n, ino(n)]));
      execFileSync(process.execPath, ['-r', failing, '-e', script], { env: { PAIRS: json, WSDIR: dir } });
      for (const name of Object.keys(was)) {
        expect(readFileSync(join(dir, name), 'utf8'), name).toBe(was[name]);
        expect(ino(name), name).toBe(before[name]);
      }
      // Its new files are gone with it.
      expect(readdirSync(dir).sort()).toEqual(['AGENTS.md', 'MEMORY.md', 'SOUL.md']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(tools, { recursive: true, force: true });
    }
  });

  it('reads a link only when it points at a regular file: one to a fifo is passed by, not waited on', async () => {
    const { json, script, to } = await rewritePass();
    const dir = mkdtempSync(join(tmpdir(), 'acl-rw-'));
    const outside = mkdtempSync(join(tmpdir(), 'acl-rw-target-'));
    try {
      execFileSync('mkfifo', [join(outside, 'pipe')]);
      symlinkSync(join(outside, 'pipe'), join(dir, 'TOOLS.md'));
      writeFileSync(join(dir, 'SOUL.md'), 'Read /source/agent/notes.md.');
      execFileSync(process.execPath, ['-e', script], { env: { PAIRS: json, WSDIR: dir }, timeout: 10_000 });
      expect(readFileSync(join(dir, 'SOUL.md'), 'utf8')).toBe(`Read ${to}/notes.md.`);
      expect(lstatSync(join(dir, 'TOOLS.md')).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('readOpenclawCrons + workspace resolution', () => {
  const root = mkdtempSync(join(tmpdir(), 'acl-cron-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const db = join(root, 'openclaw.sqlite');
  const cfg = join(root, 'openclaw.json');

  // Minimal cron_jobs table with the columns the reader selects.
  const d = new Database(db);
  d.exec(`CREATE TABLE cron_jobs (
    agent_id TEXT, name TEXT, description TEXT, schedule_kind TEXT, schedule_expr TEXT,
    schedule_tz TEXT, every_ms INTEGER, at TEXT, payload_kind TEXT, payload_message TEXT,
    sort_order INTEGER, created_at_ms INTEGER)`);
  d.prepare(`INSERT INTO cron_jobs (agent_id,name,schedule_kind,schedule_expr,schedule_tz,payload_kind,payload_message,sort_order,created_at_ms)
             VALUES (?,?,?,?,?,?,?,?,?)`).run('garden-advisor', 'Daily brief', 'cron', '0 8 * * *', 'America/Toronto', 'agentTurn', 'Write the brief', 0, 1);
  d.prepare(`INSERT INTO cron_jobs (agent_id,name,schedule_kind,schedule_expr,payload_kind,payload_message,sort_order,created_at_ms)
             VALUES (?,?,?,?,?,?,?,?)`).run('other-agent', 'Not mine', 'cron', '0 9 * * *', 'agentTurn', 'x', 0, 1);
  d.close();

  writeFileSync(cfg, JSON.stringify({ agents: { list: [{ id: 'garden-advisor', workspace: join(root, 'ws-tech') }] } }));

  it('reads only the named agent\'s crons', () => {
    const crons = readOpenclawCrons('garden-advisor', db);
    expect(crons).toHaveLength(1);
    expect(crons[0]).toMatchObject({ name: 'Daily brief', scheduleExpr: '0 8 * * *', payloadMessage: 'Write the brief' });
  });

  it('resolves a workspace path to its OpenClaw agent id', () => {
    expect(openclawAgentIdForWorkspace(join(root, 'ws-tech'), cfg)).toBe('garden-advisor');
    expect(openclawAgentIdForWorkspace(join(root, 'ws-unknown'), cfg)).toBeUndefined();
  });

  it('returns [] for a missing DB', () => {
    expect(readOpenclawCrons('garden-advisor', join(root, 'nope.sqlite'))).toEqual([]);
    expect(readOpenclawCronStore('garden-advisor', join(root, 'nope.sqlite'))).toEqual({ crons: [] });
  });

  const CHAT = '503';
  it('reads 2026.9\'s one-job_json-per-task store, skipping OpenClaw\'s own upkeep (review A45)', () => {
    const p = join(root, 'state-2026-9.sqlite');
    const s = new Database(p);
    s.exec('CREATE TABLE cron_jobs (job_id TEXT, agent_id TEXT, declaration_key TEXT, job_json TEXT, updated_at INTEGER)');
    const add = s.prepare('INSERT INTO cron_jobs VALUES (?,?,?,?,?)');
    add.run('j1', 'garden-advisor', null, JSON.stringify({ id: 'j1', name: 'Daily brief', schedule: { kind: 'cron', expr: '0 8 * * *', tz: 'America/Toronto' }, payload: { kind: 'agentTurn', message: 'Write the brief' }, sessionTarget: 'isolated', delivery: { mode: 'announce', channel: 'telegram', to: CHAT } }), 1);
    add.run('j2', 'garden-advisor', null, JSON.stringify({ id: 'j2', name: 'Water reminder', schedule: { kind: 'every', everyMs: 3_600_000 }, payload: { kind: 'systemEvent', text: 'Water the plants' }, sessionTarget: 'main' }), 1);
    add.run('j3', 'garden-advisor', 'openclaw.dreaming', JSON.stringify({ id: 'j3', name: 'upkeep', declarationKey: 'openclaw.dreaming', schedule: { kind: 'cron', expr: '0 3 * * *' }, payload: { kind: 'agentTurn', message: 'x' } }), 1);
    add.run('j4', 'other-agent', null, JSON.stringify({ id: 'j4', name: 'Not mine', schedule: { kind: 'cron', expr: '0 9 * * *' }, payload: { kind: 'agentTurn', message: 'x' } }), 1);
    s.close();
    const r = readOpenclawCronStore('garden-advisor', p);
    expect(r.error).toBeUndefined();
    expect(r.crons).toEqual([
      expect.objectContaining({ name: 'Daily brief', scheduleKind: 'cron', scheduleExpr: '0 8 * * *', scheduleTz: 'America/Toronto', payloadKind: 'agentTurn', payloadMessage: 'Write the brief', sessionTarget: 'isolated', deliveryMode: 'announce', deliveryChannel: 'telegram', deliveryTo: CHAT }),
      expect.objectContaining({ name: 'Water reminder', scheduleKind: 'every', everyMs: 3_600_000, payloadKind: 'systemEvent', payloadMessage: 'Water the plants', sessionTarget: 'main' }),
    ]);
    // …and the reminder goes back in as a system event, not an agent turn (B36).
    const args = cronAddArgs(r.crons[1]!, 'garden');
    expect(args).toEqual(expect.arrayContaining(['--system-event', 'Water the plants', '--session', 'main']));
    expect(args).not.toContain('--message');
  });

  it('a task stored with no agent is the default agent\'s: OpenClaw runs it as that one (final audit, 2026-10-22)', () => {
    const p = join(root, 'state-unowned.sqlite');
    const s = new Database(p);
    s.exec('CREATE TABLE cron_jobs (job_id TEXT, agent_id TEXT, declaration_key TEXT, job_json TEXT, updated_at INTEGER)');
    const add = s.prepare('INSERT INTO cron_jobs VALUES (?,?,?,?,?)');
    add.run('j1', null, null, JSON.stringify({ id: 'j1', name: 'Made with the CLI', schedule: { kind: 'cron', expr: '0 7 * * *' }, payload: { kind: 'agentTurn', message: 'x' } }), 1);
    add.run('j2', 'garden-advisor', null, JSON.stringify({ id: 'j2', name: 'Its own', schedule: { kind: 'cron', expr: '0 8 * * *' }, payload: { kind: 'agentTurn', message: 'x' } }), 1);
    s.close();
    const two = join(root, 'openclaw-two.json');
    writeFileSync(two, JSON.stringify({ agents: { list: [{ id: 'kitchen' }, { id: 'garden-advisor', default: true }] } }));
    expect(readOpenclawCronStore('garden-advisor', p, two).crons.map((c) => c.name)).toEqual(['Made with the CLI', 'Its own']);
    expect(readOpenclawCronStore('kitchen', p, two).crons).toEqual([]);
    // No default marked: the first entry.
    expect(readOpenclawCronStore('garden-advisor', p, cfg).crons.map((c) => c.name)).toEqual(['Made with the CLI', 'Its own']);
  });

  it('an unknown store shape or a corrupt file is an error, never "no tasks" (review A45, A13)', () => {
    const odd = join(root, 'odd.sqlite');
    const s = new Database(odd);
    s.exec('CREATE TABLE cron_jobs (job_id TEXT, agent_id TEXT, blob BLOB)');
    s.close();
    expect(readOpenclawCronStore('garden-advisor', odd)).toEqual({ crons: [], error: expect.stringMatching(/shape/) });
    const corrupt = join(root, 'corrupt.sqlite');
    writeFileSync(corrupt, 'this is not a database, just bytes '.repeat(200));
    expect(readOpenclawCronStore('garden-advisor', corrupt)).toEqual({ crons: [], error: expect.stringMatching(/could not be (read|opened)/) });
  });

  it('an interval that is not whole seconds is not rounded to another one (B49)', () => {
    expect(cronAddArgs({ scheduleKind: 'every', everyMs: 1500, payloadMessage: 'x' }, 'a')).toBeNull();
    expect(cronAddArgs({ scheduleKind: 'every', everyMs: 15_000, payloadMessage: 'x' }, 'a')).toEqual(expect.arrayContaining(['--every', '15s']));
    expect(cronAddArgs({ scheduleKind: 'every', everyMs: 90_000, payloadMessage: 'x' }, 'a')).toEqual(expect.arrayContaining(['--every', '90s']));
  });

  it('a payload kind it does not know is not guessed at (review B36)', () => {
    expect(cronAddArgs({ scheduleKind: 'every', everyMs: 60_000, payloadKind: 'webhook', payloadMessage: 'x' }, 'a')).toBeNull();
  });

  it('migrateCrons recreates each cron in the container, disabled', async () => {
    const store = new Store(new Database(':memory:'));
    const provider = new MockProvider();
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Tech', slug: 'tech', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: 'x', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'tech', workspace: { files: {}, configPatch: { agentId: 'tech', authMode: 'api-key' } }, env: {} });
    store.setAgentRuntimeRef('a1', runtimeRef);
    await provider.start(runtimeRef);
    store.setAgentState('a1', 'RUNNING');

    const res = await migrateCrons({ store, provider }, 'a1', join(root, 'ws-tech'), { configPath: cfg, dbPath: db, readyGapMs: 0 });
    expect(res).toEqual({ total: 1, carried: 1, failed: 0 });
    // the actual `cron add` was issued for the container's slug, disabled
    const add = provider.execLog.find((a) => a[0] === 'cron' && a[1] === 'add');
    expect(add).toContain('--agent');
    expect(add).toContain('tech');
    expect(add).toContain('--disabled');
    expect(add).toContain('--cron');
    expect(add).toContain('0 8 * * *');

    // Adopted again (or retried): the task brought over before is there, disabled; no second copy (B37).
    provider.execResponses.set('cron list', { code: 0, stdout: JSON.stringify({ jobs: [{ id: 'j9', name: 'Daily brief', enabled: false, schedule: { kind: 'cron', expr: '0 8 * * *', tz: 'America/Toronto' }, payload: { kind: 'agentTurn', message: 'Write the brief' } }] }), stderr: '' });
    const before = provider.execLog.filter((a) => a[0] === 'cron' && a[1] === 'add').length;
    const again = await migrateCrons({ store, provider }, 'a1', join(root, 'ws-tech'), { configPath: cfg, dbPath: db, readyGapMs: 0 });
    expect(again).toEqual({ total: 1, carried: 1, failed: 0 });
    expect(provider.execLog.filter((a) => a[0] === 'cron' && a[1] === 'add').length).toBe(before);
  });

  it('a task there already with the same name but another time, prompt or zone is another task, and is added (review R20)', async () => {
    const store = new Store(new Database(':memory:'));
    const provider = new MockProvider();
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Tech', slug: 'tech', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: 'x', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'tech', workspace: { files: {}, configPatch: { agentId: 'tech', authMode: 'api-key' } }, env: {} });
    store.setAgentRuntimeRef('a1', runtimeRef);
    await provider.start(runtimeRef);
    store.setAgentState('a1', 'RUNNING');
    // The source: a one-shot reminder for December, and the daily brief.
    const src = join(root, 'two.sqlite');
    const d2 = new Database(src);
    d2.exec(`CREATE TABLE cron_jobs (agent_id TEXT, name TEXT, description TEXT, schedule_kind TEXT, schedule_expr TEXT,
      schedule_tz TEXT, every_ms INTEGER, at TEXT, payload_kind TEXT, payload_message TEXT, sort_order INTEGER, created_at_ms INTEGER)`);
    d2.prepare(`INSERT INTO cron_jobs (agent_id,name,schedule_kind,at,payload_kind,payload_message,sort_order,created_at_ms) VALUES (?,?,?,?,?,?,?,?)`)
      .run('garden-advisor', 'Reminder', 'at', '2026-12-01T12:00:00Z', 'agentTurn', 'new reminder', 0, 1);
    d2.prepare(`INSERT INTO cron_jobs (agent_id,name,schedule_kind,schedule_expr,schedule_tz,payload_kind,payload_message,sort_order,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run('garden-advisor', 'Daily brief', 'cron', '0 8 * * *', 'America/Toronto', 'agentTurn', 'Write the brief', 1, 2);
    d2.close();
    // The agent already has a "Reminder" for November and a "Daily brief" with another prompt: two other tasks.
    const jobs = (reminderAt: string, briefMessage: string) => JSON.stringify({ jobs: [
      { id: 'j1', name: 'Reminder', enabled: false, schedule: { kind: 'at', at: reminderAt }, payload: { kind: 'agentTurn', message: 'unrelated reminder' } },
      { id: 'j2', name: 'Daily brief', enabled: false, schedule: { kind: 'cron', expr: '0 8 * * *', tz: 'America/Toronto' }, payload: { kind: 'agentTurn', message: briefMessage } },
    ] });
    provider.execResponses.set('cron list', { code: 0, stdout: jobs('2026-11-01T12:00:00Z', 'Something else'), stderr: '' });
    const adds = () => provider.execLog.filter((a) => a[0] === 'cron' && a[1] === 'add');
    expect(await migrateCrons({ store, provider }, 'a1', join(root, 'ws-tech'), { configPath: cfg, dbPath: src, readyGapMs: 0 })).toEqual({ total: 2, carried: 2, failed: 0 });
    expect(adds().map((a) => a[a.indexOf('--name') + 1])).toEqual(['Reminder', 'Daily brief']);
    expect(adds()[0]).toEqual(expect.arrayContaining(['--at', '2026-12-01T12:00:00Z']));
    // Brought over, both are there as they were made: adopted again, neither is added twice (B37 still holds).
    provider.execResponses.set('cron list', { code: 0, stdout: JSON.stringify({ jobs: [
      { id: 'j3', name: 'Reminder', enabled: false, schedule: { kind: 'at', at: '2026-12-01T12:00:00Z' }, payload: { kind: 'agentTurn', message: 'new reminder' } },
      { id: 'j4', name: 'Daily brief', enabled: false, schedule: { kind: 'cron', expr: '0 8 * * *', tz: 'America/Toronto' }, payload: { kind: 'agentTurn', message: 'Write the brief' } },
    ] }), stderr: '' });
    const before = adds().length;
    expect(await migrateCrons({ store, provider }, 'a1', join(root, 'ws-tech'), { configPath: cfg, dbPath: src, readyGapMs: 0 })).toEqual({ total: 2, carried: 2, failed: 0 });
    expect(adds().length).toBe(before);
  });

  /**
   * A running agent "tech" and a 2026.9 source store holding `jobs` for
   * garden-advisor, with the ids s0, s1, …. The gateway answers each add with
   * the copy it made (c1, c2, …), as `cron add --json` does; `refuse` fails an
   * add. `before`: the agent was there before adopts kept what they carried.
   * `rolledBack`: an older release made it, after the table was made (an
   * upgrade rolled back); the next start is this release's.
   */
  async function adoptWorld(file: string, jobs: object[], opts: { before?: boolean; rolledBack?: boolean; refuse?: (argv: string[]) => boolean } = {}) {
    const db = new Database(':memory:');
    let store = new Store(db);
    const provider = new MockProvider();
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Tech', slug: 'tech', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: 'x', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    // A database from before the table (v2.190.0, whose schema was step 112): the upgrade's start made the table with
    // no row for an agent already there. Dropping the table under a later ledger is a damaged database, which the
    // start refuses (HB-1871), so the agent loses its row here and the next start marks it.
    if (opts.before) { db.prepare('DELETE FROM adopt_carried_tasks WHERE agent_id = ?').run('a1'); store = new Store(db); }
    // The older release writes the agent and nothing of this table.
    if (opts.rolledBack) { db.prepare('DELETE FROM adopt_carried_tasks WHERE agent_id = ?').run('a1'); store = new Store(db); }
    let made = 0;
    const exec = provider.exec.bind(provider);
    provider.exec = async (ref, argv, o) => {
      const res = await exec(ref, argv, o);
      if (argv[0] !== 'cron' || argv[1] !== 'add') return res;
      if (opts.refuse?.(argv)) return { code: 1, stdout: '', stderr: 'refused' };
      return res.code === 0 && !res.stdout ? { ...res, stdout: JSON.stringify({ id: `c${++made}` }) } : res;
    };
    const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'tech', workspace: { files: {}, configPatch: { agentId: 'tech', authMode: 'api-key' } }, env: {} });
    store.setAgentRuntimeRef('a1', runtimeRef);
    await provider.start(runtimeRef);
    store.setAgentState('a1', 'RUNNING');
    const src = join(root, file);
    const s = new Database(src);
    s.exec('CREATE TABLE cron_jobs (job_id TEXT, agent_id TEXT, declaration_key TEXT, job_json TEXT, updated_at INTEGER)');
    jobs.forEach((j, i) => s.prepare('INSERT INTO cron_jobs VALUES (?,?,?,?,?)').run(`s${i}`, 'garden-advisor', null, JSON.stringify(j), 1));
    s.close();
    const adopt = () => migrateCrons({ store, provider }, 'a1', join(root, 'ws-tech'), { configPath: cfg, dbPath: src, readyGapMs: 0 });
    const adds = () => provider.execLog.filter((a) => a[0] === 'cron' && a[1] === 'add');
    const list = (jobs: object[]) => provider.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs }) });
    return { db, store, provider, runtimeRef, adopt, adds, list };
  }

  it('a task there already for another recipient is another task, and is added (HB-0287)', async () => {
    const OTHER = '504';
    const brief = { name: 'Daily brief', schedule: { kind: 'every', everyMs: 3_600_000 }, payload: { kind: 'agentTurn', message: 'Write the brief' } };
    const { list, adopt, adds } = await adoptWorld('recipients.sqlite', [{ ...brief, sessionTarget: 'isolated', delivery: { mode: 'announce', channel: 'telegram', to: CHAT } }]);
    list([
      { id: 'j1', enabled: false, ...brief, delivery: { mode: 'announce', channel: 'telegram', to: OTHER } },
    ]);
    expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
    expect(adds()).toHaveLength(1);
    expect(adds()[0]).toEqual(expect.arrayContaining(['--channel', 'telegram', '--to', CHAT]));
    // The one brought over (its recipient written channel-qualified) is not added twice.
    list([
      { id: 'j1', enabled: false, ...brief, delivery: { mode: 'announce', channel: 'telegram', to: OTHER } },
      { id: 'j2', enabled: false, ...brief, delivery: { mode: 'announce', channel: 'telegram', to: `telegram:${CHAT}` } },
    ]);
    expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
    expect(adds()).toHaveLength(1);
  });

  it('a task bound to a conversation is bound to the same conversation of the adopted agent (HB-0288)', async () => {
    const { provider, adopt, adds } = await adoptWorld('bound.sqlite', [
      { name: 'Console brief', schedule: { kind: 'every', everyMs: 3_600_000 }, payload: { kind: 'agentTurn', message: 'Write the brief' }, sessionTarget: 'current', sessionKey: 'agent:garden-advisor:main', delivery: { mode: 'announce' } },
      { name: 'Elsewhere', schedule: { kind: 'every', everyMs: 3_600_000 }, payload: { kind: 'agentTurn', message: 'x' }, sessionTarget: 'current', sessionKey: 'agent:other-agent:main', delivery: { mode: 'announce' } },
    ]);
    // The second is bound to another agent's conversation: reported, not carried unbound.
    expect(await adopt()).toEqual({ total: 2, carried: 1, failed: 1 });
    expect(adds()).toHaveLength(1);
    expect(adds()[0]).toEqual(expect.arrayContaining(['--session', 'current', '--session-key', 'agent:tech:main']));
    // Its conversation is made sure of first, as for a task the app binds.
    const created = provider.execLog.find((a) => a[0] === 'gateway' && a[2] === 'sessions.create');
    expect(created && JSON.parse(created[4]!)).toEqual({ key: 'agent:tech:main', agentId: 'tech' });
  });

  it('a task on a custom conversation of its own (session:standup) is carried as it is (HB-0288)', async () => {
    const { adopt, adds } = await adoptWorld('custom.sqlite', [
      { name: 'Standup', schedule: { kind: 'every', everyMs: 3_600_000 }, payload: { kind: 'agentTurn', message: 'Plan the day' }, sessionTarget: 'session:standup', delivery: { mode: 'none' } },
      { name: 'Mapped', schedule: { kind: 'every', everyMs: 3_600_000 }, payload: { kind: 'agentTurn', message: 'Water the beds' }, sessionTarget: 'session:agent:garden-advisor:beds', delivery: { mode: 'none' } },
    ]);
    // OpenClaw scopes a key with no agent: prefix to the agent that runs it.
    expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
    expect(adds()[0]).toEqual(expect.arrayContaining(['--session', 'session:standup']));
    expect(adds()[1]).toEqual(expect.arrayContaining(['--session', 'session:agent:tech:beds']));
  });

  describe('which tasks an adopt carried, by their ids in the source (HB-0985)', () => {
    const brief = { schedule: { kind: 'every', everyMs: 3_600_000 }, payload: { kind: 'agentTurn', message: 'Write the brief' } };
    const after = (argv: string[], flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
    /** The copy the gateway holds after `add`: its schedule and prompt, where the add put it, and `given` for the delivery OpenClaw gives one added with none. */
    function copyOf(id: string, task: Record<string, any>, add: string[], given?: Record<string, any>): Record<string, any> {
      const route = { channel: after(add, '--channel'), to: after(add, '--to'), accountId: after(add, '--account') };
      const delivery = add.includes('--no-deliver') ? { mode: 'none' }
        : add.includes('--announce') ? { mode: 'announce', ...Object.fromEntries(Object.entries(route).filter(([, v]) => v)) } : given;
      const copy: Record<string, any> = { id, enabled: false, name: task.name, ...brief, sessionTarget: after(add, '--session') };
      if (after(add, '--session-key')) copy.sessionKey = after(add, '--session-key');
      if (delivery) copy.delivery = delivery;
      return copy;
    }
    /** A task as the gateway holds it after `cron edit` with these arguments (the ones the sweep sends). */
    function edited(job: Record<string, any>, args: string[]): Record<string, any> {
      const out: Record<string, any> = { ...job, delivery: { ...job.delivery } };
      if (args.includes('--session')) out.sessionTarget = after(args, '--session');
      if (args.includes('--session-key')) out.sessionKey = after(args, '--session-key');
      if (args.includes('--clear-session-key')) delete out.sessionKey;
      if (args.includes('--announce')) out.delivery.mode = 'announce';
      if (args.includes('--channel')) out.delivery.channel = after(args, '--channel');
      if (args.includes('--to')) out.delivery.to = after(args, '--to');
      if (args.includes('--clear-channel')) delete out.delivery.channel;
      if (args.includes('--clear-to')) delete out.delivery.to;
      if (args.includes('--clear-account')) delete out.delivery.accountId;
      return out;
    }
    /**
     * Adopt one task; let the real sweep re-point its copy at `target`; adopt
     * again. `given`: the delivery OpenClaw gives a copy added with none.
     * Returns the adds of each adopt and the copy as the sweep left it.
     */
    async function adoptSweepAdopt(file: string, task: Record<string, any>, target: Parameters<typeof retargetImplicitCrons>[3], given?: Record<string, any>) {
      const { provider, runtimeRef, adopt, adds, list } = await adoptWorld(file, [task]);
      list([]);
      expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
      const first = adds().length;
      const copy = copyOf('c1', task, adds()[0]!, given);
      list([copy]);
      provider.info = async () => ({ openclawVersion: '2026.9.8' }) as never;
      expect(await retargetImplicitCrons(provider, runtimeRef, 'tech', target)).toMatchObject({ changed: 1, failed: 0 });
      const swept = edited(copy, provider.execLog.filter((a) => a[0] === 'cron' && a[1] === 'edit').at(-1)!);
      list([swept]);
      expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
      return { first, again: adds().length - first, swept };
    }

    it('recognizes a legacy copy after the sweep removes its recipient (HB-1169)', async () => {
      const task = { name: 'Daily brief', ...brief, sessionTarget: 'isolated', delivery: { mode: 'announce', channel: 'telegram', to: CHAT } };
      const other = { ...task, payload: { kind: 'agentTurn', message: 'Different brief' } };
      const { store, db, provider, runtimeRef, list, adopt, adds } = await adoptWorld('legacy-retarget.sqlite', [other, task], { before: true });
      const copy = { id: 'old-copy', enabled: false, ...task };
      list([copy, { ...copy, id: 'removed' }]);
      expect(store.carriedTasks('a1')).toEqual([]);
      // The owner has no chat app. The sweep moves the result to the console.
      provider.infoOverride.set(runtimeRef, { openclawVersion: '2026.9.8' });
      const sweeps = createTaskSweeps({
        store, providerFor: () => provider, trace: () => () => {}, taskNotePush: { waiting: async () => false },
        appUrl: () => undefined, applyFilesCap: async () => ({ applied: 0 }), finishDeferredAdopts: async () => {},
        warn: () => {}, sweepsOn: false,
      });
      await sweeps.retargetCronSweep();
      const edit = provider.execLog.find((a) => a[0] === 'cron' && a[1] === 'edit' && a[2] === copy.id);
      expect(edit).toEqual(expect.arrayContaining(['--clear-channel', '--clear-to']));
      const swept = edited(copy, edit!);
      expect(swept.delivery).toEqual({ mode: 'announce' });
      const marks = () => db.prepare('SELECT job_id, route FROM adopt_task_routes ORDER BY job_id').all();
      expect(marks()).toEqual(['old-copy', 'removed'].map((job_id) => ({ job_id, route: expect.stringMatching(/^[a-f0-9]{64}$/) })));
      list([{ ...swept, payload: other.payload }]);
      await sweeps.retargetCronSweep();
      expect(marks()).toEqual([{ job_id: 'old-copy', route: expect.any(String) }]);
      expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
      expect(adds().map((args) => args[args.indexOf('--message') + 1])).toEqual(['Different brief']);
      expect(store.carriedTasks('a1')).toEqual([
        expect.objectContaining({ sourceId: 's0', copyId: 'c1' }),
        expect.objectContaining({ sourceId: 's1', copyId: 'old-copy' }),
      ]);
      expect(marks()).toEqual([]);
    });

    it('reads each task\'s id in its source store', () => {
      const p = join(root, 'ids.sqlite');
      const s = new Database(p);
      s.exec('CREATE TABLE cron_jobs (job_id TEXT, agent_id TEXT, declaration_key TEXT, job_json TEXT, updated_at INTEGER)');
      s.prepare('INSERT INTO cron_jobs VALUES (?,?,?,?,?)').run('t-1', 'garden-advisor', null, JSON.stringify({ id: 't-1', name: 'A', ...brief }), 1);
      s.prepare('INSERT INTO cron_jobs VALUES (?,?,?,?,?)').run(null, 'garden-advisor', null, JSON.stringify({ id: 't-2', name: 'B', ...brief }), 1);
      s.close();
      expect(readOpenclawCronStore('garden-advisor', p, cfg).crons.map((c) => c.sourceId)).toEqual(['t-1', 't-2']);
      // The older store: by its id column, and none when it has none.
      const old = join(root, 'ids-old.sqlite');
      const o = new Database(old);
      o.exec(`CREATE TABLE cron_jobs (id TEXT, agent_id TEXT, name TEXT, description TEXT, schedule_kind TEXT, schedule_expr TEXT,
        schedule_tz TEXT, every_ms INTEGER, at TEXT, payload_kind TEXT, payload_message TEXT, sort_order INTEGER, created_at_ms INTEGER)`);
      o.prepare(`INSERT INTO cron_jobs (id,agent_id,name,schedule_kind,every_ms,payload_kind,payload_message,sort_order,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?)`)
        .run('t-3', 'garden-advisor', 'C', 'every', 3_600_000, 'agentTurn', 'x', 0, 1);
      o.close();
      expect(readOpenclawCronStore('garden-advisor', old, cfg).crons.map((c) => c.sourceId)).toEqual(['t-3']);
      expect(readOpenclawCrons('garden-advisor', db).map((c) => c.sourceId)).toEqual([undefined]);
    });

    it('a task there already for another conversation or from another bot is another task, and is added', async () => {
      const bound = { name: 'Console brief', ...brief, sessionTarget: 'current', sessionKey: 'agent:garden-advisor:main', delivery: { mode: 'none' } };
      const sent = { name: 'Daily brief', ...brief, sessionTarget: 'isolated', delivery: { mode: 'announce', channel: 'telegram', to: CHAT, accountId: 'kitchenbot' } };
      const { store, adopt, adds, list } = await adoptWorld('bindings.sqlite', [bound, sent]);
      // The agent has both already, but on another of its conversations and from another of its bots.
      const others = [
        { id: 'x1', enabled: false, ...bound, sessionKey: 'agent:tech:standup' },
        { id: 'x2', enabled: false, ...sent, delivery: { ...sent.delivery, accountId: 'pantrybot' } },
      ];
      list(others);
      expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
      expect(adds()).toHaveLength(2);
      expect(adds()[0]).toEqual(expect.arrayContaining(['--json', '--session-key', 'agent:tech:main']));
      expect(adds()[1]).toEqual(expect.arrayContaining(['--json', '--account', 'kitchenbot']));
      expect(store.carriedTasks('a1')).toEqual([
        { sourceAgent: 'garden-advisor', sourceId: 's0', copyId: 'c1', fingerprint: carriedFp('c1') },
        { sourceAgent: 'garden-advisor', sourceId: 's1', copyId: 'c2', fingerprint: carriedFp('c2') },
      ]);
      // Adopted again with the two it carried there beside the others: neither is added twice (B37).
      list([...others, copyOf('c1', bound, adds()[0]!), copyOf('c2', sent, adds()[1]!)]);
      expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
      expect(adds()).toHaveLength(2);
    });

    it('two tasks alike but for their conversation are both carried, the one whose add failed on the retry', async () => {
      const a = { name: 'Daily brief', ...brief, sessionTarget: 'current', sessionKey: 'agent:garden-advisor:main' };
      const b = { ...a, sessionKey: 'agent:garden-advisor:standup' };
      let refuse = true;
      const { adopt, adds, list } = await adoptWorld('alike.sqlite', [a, b], { refuse: (argv) => refuse && argv.includes('agent:tech:main') });
      list([]);
      expect(await adopt()).toEqual({ total: 2, carried: 1, failed: 1 });
      refuse = false;
      const first = adds().length;
      list([copyOf('c1', b, adds()[1]!)]);
      expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
      expect(adds().slice(first)).toHaveLength(1);
      expect(adds()[first]).toEqual(expect.arrayContaining(['--session-key', 'agent:tech:main']));
      // Both there now: a third adopt adds nothing.
      list([copyOf('c1', b, adds()[1]!), copyOf('c2', a, adds()[first]!)]);
      expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
      expect(adds()).toHaveLength(first + 1);
    });

    it('a task from another bot than the copy there is added on a retry, though it names no recipient', async () => {
      // The same brief from two of its bots, each to whoever wrote last.
      const fromA = { name: 'Daily brief', ...brief, sessionTarget: 'isolated', delivery: { mode: 'announce', channel: 'telegram', accountId: 'kitchenbot' } };
      const fromB = { ...fromA, delivery: { ...fromA.delivery, accountId: 'pantrybot' } };
      let refuse = true;
      const { adopt, adds, list } = await adoptWorld('two-bots.sqlite', [fromA, fromB], { refuse: (argv) => refuse && argv.includes('kitchenbot') });
      list([]);
      // The first adopt carried only B's (A's add failed): the retry adds A's, and B's once.
      expect(await adopt()).toEqual({ total: 2, carried: 1, failed: 1 });
      refuse = false;
      const first = adds().length;
      list([copyOf('c1', fromB, adds()[1]!)]);
      expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
      expect(adds().slice(first).map((x) => after(x, '--account'))).toEqual(['kitchenbot']);
    });

    it('a recorded copy gone is added again, and never counted as another task\'s copy', async () => {
      const a = { name: 'Daily brief', ...brief, sessionTarget: 'current', sessionKey: 'agent:garden-advisor:main' };
      const b = { ...a, sessionKey: 'agent:garden-advisor:standup' };
      const { adopt, adds, list } = await adoptWorld('gone.sqlite', [a, b]);
      list([]);
      expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
      // The owner deleted A's copy; B's looks just like it but for its conversation.
      list([copyOf('c2', b, adds()[1]!)]);
      expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
      expect(adds()).toHaveLength(3);
      expect(adds()[2]).toEqual(expect.arrayContaining(['--session-key', 'agent:tech:main']));
    });

    it('a task the sweep pointed at the console after an adopt is not added again by the next adopt', async () => {
      const task = { name: 'Daily brief', ...brief, sessionTarget: 'isolated', delivery: { mode: 'announce' } };
      const { first, again, swept } = await adoptSweepAdopt('swept-console.sqlite', task, { session: 'agent:tech:main' });
      // The sweep bound it to the console conversation: another session than the one it came with.
      expect(swept).toMatchObject({ sessionTarget: 'current', sessionKey: 'agent:tech:main' });
      expect([first, again]).toEqual([1, 0]);
    });

    it('a bound task the sweep pointed at the owner\'s chat after an adopt is not added again by the next adopt', async () => {
      const task = { name: 'Console brief', ...brief, sessionTarget: 'current', sessionKey: 'agent:garden-advisor:main', delivery: { mode: 'announce' } };
      const { first, again, swept } = await adoptSweepAdopt('swept-chat.sqlite', task, { channel: 'telegram', to: CHAT });
      // The sweep unbound it to announce in the owner's chat.
      expect(swept).toMatchObject({ sessionTarget: 'isolated', delivery: { mode: 'announce', channel: 'telegram', to: CHAT } });
      expect(swept.sessionKey).toBeUndefined();
      expect([first, again]).toEqual([1, 0]);
    });

    // OpenClaw gives an agent turn or command added with no delivery, on any target but main, `announce`.
    it('an isolated task with no delivery of its own, which OpenClaw gives one the sweep re-points, is not added again', async () => {
      const task = { name: 'Daily brief', ...brief, sessionTarget: 'isolated' };
      const { first, again, swept } = await adoptSweepAdopt('no-delivery-isolated.sqlite', task, { session: 'agent:tech:main' }, { mode: 'announce' });
      expect(swept).toMatchObject({ sessionTarget: 'current', sessionKey: 'agent:tech:main' });
      expect([first, again]).toEqual([1, 0]);
    });

    it('a task on a conversation of its own with no delivery, swept to the console of an agent in no chat app, is not added again', async () => {
      const task = { name: 'Daily brief', ...brief, sessionTarget: 'session:agent:garden-advisor:standup' };
      const { first, again, swept } = await adoptSweepAdopt('no-delivery-session.sqlite', task, { session: 'agent:tech:main' }, { mode: 'announce' });
      expect(swept).toMatchObject({ sessionTarget: 'current', sessionKey: 'agent:tech:main' });
      expect([first, again]).toEqual([1, 0]);
    });

    it('a bound task with no delivery, swept to the owner\'s chat, is not added again', async () => {
      const task = { name: 'Daily brief', ...brief, sessionTarget: 'current', sessionKey: 'agent:garden-advisor:main' };
      const { first, again, swept } = await adoptSweepAdopt('no-delivery-current.sqlite', task, { channel: 'telegram', to: CHAT }, { mode: 'announce' });
      expect(swept).toMatchObject({ sessionTarget: 'isolated', delivery: { mode: 'announce', channel: 'telegram', to: CHAT } });
      expect(swept.sessionKey).toBeUndefined();
      expect([first, again]).toEqual([1, 0]);
    });

    it('a task with no delivery of its own, which the sweep leaves alone, is added beside a copy on another conversation', async () => {
      const bound = { name: 'Console brief', ...brief, sessionTarget: 'current', sessionKey: 'agent:garden-advisor:main' };
      const { provider, runtimeRef, adopt, adds, list } = await adoptWorld('no-delivery.sqlite', [bound]);
      // The agent has it already, on another of its conversations, and the sweep would not touch that copy.
      list([{ id: 'x1', enabled: false, ...bound, sessionKey: 'agent:tech:standup' }]);
      provider.info = async () => ({ openclawVersion: '2026.9.8' }) as never;
      expect(await retargetImplicitCrons(provider, runtimeRef, 'tech', { session: 'agent:tech:main' })).toMatchObject({ changed: 0 });
      expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
      expect(adds()).toHaveLength(1);
      expect(adds()[0]).toEqual(expect.arrayContaining(['--session-key', 'agent:tech:main']));
    });

    it('on an agent from before these were kept, a copy an older adopt made is matched as before and never added twice', async () => {
      const task = { name: 'Daily brief', ...brief, sessionTarget: 'isolated', delivery: { mode: 'announce' } };
      const { store, adopt, adds, list } = await adoptWorld('before.sqlite', [task], { before: true });
      expect(store.mayHoldUnrecordedCarriedTasks('a1')).toBe(true);
      // The older adopt's copy, which the sweep has since pointed at the console.
      list([{ id: 'x1', enabled: false, ...task, sessionTarget: 'current', sessionKey: 'agent:tech:main' }]);
      expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
      expect(adds()).toHaveLength(0);
      expect(store.carriedTasks('a1')).toEqual([{ sourceAgent: 'garden-advisor', sourceId: 's0', copyId: 'x1', fingerprint: carriedFp('x1') }]);
      // An agent made since is not one of them; a deleted agent's rows go with it.
      store.insertAgent({ id: 'a2', ownerId: 'o', name: 'Garden', slug: 'garden', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: 'x', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
      expect(store.mayHoldUnrecordedCarriedTasks('a2')).toBe(false);
      store.scrubAgentResidue('a1');
      expect(store.carriedTasks('a1')).toEqual([]);
      expect(store.mayHoldUnrecordedCarriedTasks('a1')).toBe(false);
    });

    it('an agent an older release made after a rollback is marked at the next start, and its older copy matched by look', async () => {
      const task = { name: 'Daily brief', ...brief, sessionTarget: 'isolated', delivery: { mode: 'announce' } };
      // This release ran (the table is there), then the older one made the agent and adopted into it.
      const { db, store, adopt, adds, list } = await adoptWorld('rolled-back.sqlite', [task], { rolledBack: true });
      expect(store.mayHoldUnrecordedCarriedTasks('a1')).toBe(true);
      // The older adopt's copy, as it carried it: not added a second time.
      list([{ id: 'x1', enabled: false, ...task }]);
      expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
      expect(adds()).toHaveLength(0);
      expect(store.carriedTasks('a1')).toEqual([{ sourceAgent: 'garden-advisor', sourceId: 's0', copyId: 'x1', fingerprint: carriedFp('x1') }]);
      // One this release made is not taken for an older release's at a start.
      store.insertAgent({ id: 'a2', ownerId: 'o', name: 'Garden', slug: 'garden', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: 'x', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
      new Store(db);
      expect(store.mayHoldUnrecordedCarriedTasks('a2')).toBe(false);
      expect(store.carriedTasks('a2')).toEqual([]);
    });

    it('a copy the gateway gave no id for is found by look, and added again once its owner deleted it', async () => {
      const task = { name: 'Daily brief', ...brief, sessionTarget: 'isolated', delivery: { mode: 'announce' } };
      const { store, provider, adopt, adds, list } = await adoptWorld('no-id-answer.sqlite', [task]);
      // A gateway that answers the add with no id it can read.
      provider.execResponses.set('cron add', { code: 0, stderr: '', stdout: 'Added.\n' });
      list([]);
      expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
      expect(store.carriedTasks('a1')).toEqual([{ sourceAgent: 'garden-advisor', sourceId: 's0', fingerprint: carriedFp('') }]);
      // Its owner deleted it: the next adopt adds it again.
      list([]);
      expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
      expect(adds()).toHaveLength(2);
      // There: found by look, and its id kept for the adopts after.
      list([{ id: 'x2', enabled: false, ...task }]);
      expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
      expect(adds()).toHaveLength(2);
      expect(store.carriedTasks('a1')).toEqual([{ sourceAgent: 'garden-advisor', sourceId: 's0', copyId: 'x2', fingerprint: carriedFp('x2') }]);
    });

    it('in one run, a copy matched to one task is not then matched to a second alike but for its conversation', async () => {
      const b = { name: 'Daily brief', ...brief, sessionTarget: 'current', sessionKey: 'agent:garden-advisor:standup' };
      const a = { ...b, sessionKey: 'agent:garden-advisor:main' };
      for (const [name, order] of [['ba', [b, a]], ['ab', [a, b]]] as const) {
        const { store, adopt, adds, list } = await adoptWorld(`one-run-${name}.sqlite`, [...order], { before: true });
        // The older adopt carried only B's (A's add failed then).
        list([{ id: 'xb', enabled: false, ...b, sessionKey: 'agent:tech:standup' }]);
        expect(await adopt(), name).toEqual({ total: 2, carried: 2, failed: 0 });
        expect(adds(), name).toHaveLength(1);
        expect(adds()[0], name).toEqual(expect.arrayContaining(['--session-key', 'agent:tech:main']));
        expect(store.carriedTasks('a1'), name).toContainEqual({ sourceAgent: 'garden-advisor', sourceId: `s${order.indexOf(b)}`, copyId: 'xb', fingerprint: carriedFp('xb') });
      }
    });

    it('in one run, a task naming its recipient takes the copy for it before one naming none takes any', async () => {
      const ownerChat = '509'; // made up
      const a = { name: 'Daily brief', ...brief, sessionTarget: 'isolated', delivery: { mode: 'announce' } };
      const b = { ...a, delivery: { mode: 'announce', channel: 'telegram', to: CHAT } };
      const { adopt, adds, list } = await adoptWorld('named-first.sqlite', [a, b], { before: true });
      // The older adopt's two copies: B's, and A's since pointed at the owner's chat by the sweep.
      list([
        { id: 'xb', enabled: false, ...b },
        { id: 'xa', enabled: false, ...a, delivery: { mode: 'announce', channel: 'telegram', to: ownerChat } },
      ]);
      expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
      expect(adds()).toHaveLength(0);
    });

    it('a copy from another bot is not the task\'s: in either order, only the task whose copy is missing is added', async () => {
      const a = { name: 'Daily brief', ...brief, sessionTarget: 'isolated', delivery: { mode: 'announce', channel: 'telegram', accountId: 'kitchenbot' } };
      const b = { ...a, delivery: { ...a.delivery, accountId: 'pantrybot' } };
      for (const [name, order] of [['ab', [a, b]], ['ba', [b, a]]] as const) {
        const { adopt, adds, list } = await adoptWorld(`bots-${name}.sqlite`, [...order], { before: true });
        // The older adopt carried only B's (A's add failed then).
        list([{ id: 'xb', enabled: false, ...b }]);
        expect(await adopt(), name).toEqual({ total: 2, carried: 2, failed: 0 });
        expect(adds().map((x) => after(x, '--account')), name).toEqual(['kitchenbot']);
      }
    });

    it('a copy the sweep re-pointed, like two tasks alike but for their conversation, is not given to either: nothing is added', async () => {
      const a = { name: 'Daily brief', ...brief, sessionTarget: 'current', sessionKey: 'agent:garden-advisor:main', delivery: { mode: 'announce' } };
      const b = { ...a, sessionKey: 'agent:garden-advisor:standup' };
      const { sessionKey: _key, ...unbound } = b;
      for (const [name, order] of [['ab', [a, b]], ['ba', [b, a]]] as const) {
        const { adopt, adds, list } = await adoptWorld(`swept-alike-${name}.sqlite`, [...order], { before: true });
        // B's copy, since pointed at the owner's chat: nothing in it says whose it was.
        list([{ id: 'xb', enabled: false, ...unbound, sessionTarget: 'isolated', delivery: { mode: 'announce', channel: 'telegram', to: CHAT } }]);
        expect(await adopt(), name).toEqual({ total: 2, carried: 2, failed: 0 });
        expect(adds(), name).toHaveLength(0);
      }
    });

    it('a task naming its recipient with no session of its own takes the copy for it, beside one naming none', async () => {
      const ownerChat = '509'; // made up
      const a = { name: 'Daily brief', ...brief, sessionTarget: 'isolated', delivery: { mode: 'announce' } };
      const b = { name: 'Daily brief', ...brief, delivery: { mode: 'announce', channel: 'telegram', to: CHAT } };
      // Both copies there (A's since pointed at the owner's chat): nothing is added.
      const both = await adoptWorld('named-no-session.sqlite', [a, b], { before: true });
      both.list([
        { id: 'xb', enabled: false, ...b, sessionTarget: 'isolated' },
        { id: 'xa', enabled: false, ...a, delivery: { mode: 'announce', channel: 'telegram', to: ownerChat } },
      ]);
      expect(await both.adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
      expect(both.adds()).toHaveLength(0);
      // Only B's: B takes it, and A, whose copy is gone, is added.
      const one = await adoptWorld('named-no-session-one.sqlite', [a, b], { before: true });
      one.list([{ id: 'xb', enabled: false, ...b, sessionTarget: 'isolated' }]);
      expect(await one.adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
      expect(one.adds()).toHaveLength(1);
      expect(one.adds()[0]).not.toContain('--to');
    });

    it('tasks carried from a store that gives them no ids are matched as before once it does', async () => {
      // The older store: no task ids. Its tasks are carried, and none can be recorded.
      const old = join(root, 'no-ids.sqlite');
      const o = new Database(old);
      o.exec(`CREATE TABLE cron_jobs (agent_id TEXT, name TEXT, description TEXT, schedule_kind TEXT, schedule_expr TEXT,
        schedule_tz TEXT, every_ms INTEGER, at TEXT, payload_kind TEXT, payload_message TEXT, session_target TEXT, delivery_mode TEXT,
        sort_order INTEGER, created_at_ms INTEGER)`);
      o.prepare(`INSERT INTO cron_jobs (agent_id,name,schedule_kind,every_ms,payload_kind,payload_message,session_target,delivery_mode,sort_order,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run('garden-advisor', 'Daily brief', 'every', 3_600_000, 'agentTurn', 'Write the brief', 'isolated', 'announce', 0, 1);
      o.close();
      const task = { name: 'Daily brief', ...brief, sessionTarget: 'isolated', delivery: { mode: 'announce' } };
      const { store, provider, adopt, adds, list } = await adoptWorld('with-ids.sqlite', [task]);
      list([]);
      expect(await migrateCrons({ store, provider }, 'a1', join(root, 'ws-tech'), { configPath: cfg, dbPath: old, readyGapMs: 0 })).toEqual({ total: 1, carried: 1, failed: 0 });
      expect(store.carriedTasks('a1')).toEqual([]);
      expect(store.mayHoldUnrecordedCarriedTasks('a1')).toBe(true);
      // Its OpenClaw upgraded, the same task has an id now: adopted again, it is not added twice.
      list([{ ...copyOf('c1', task, adds()[0]!), sessionTarget: 'current', sessionKey: 'agent:tech:main' }]);
      expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
      expect(adds()).toHaveLength(1);
      expect(store.carriedTasks('a1')).toEqual([{ sourceAgent: 'garden-advisor', sourceId: 's0', copyId: 'c1', fingerprint: carriedFp('c1') }]);
    });

    // HB-1200, as the owner chose: a task edited in the old workspace since it
    // was carried keeps its copy as it was, and the adopt says how many.
    describe('a source task edited since it was carried (HB-1200)', () => {
      /** The source task with that id, as its store now holds it. */
      const rewrite = (file: string, id: string, job: object) => {
        const s = new Database(join(root, file));
        try { s.prepare('UPDATE cron_jobs SET job_json = ? WHERE job_id = ?').run(JSON.stringify(job), id); } finally { s.close(); }
      };
      const daily = { name: 'Daily brief', schedule: { kind: 'cron', expr: '0 8 * * *', tz: 'America/Toronto' }, payload: { kind: 'agentTurn', message: 'Write the brief' }, sessionTarget: 'isolated', delivery: { mode: 'announce' } };
      const hourly = { name: 'Water check', ...brief, sessionTarget: 'isolated', delivery: { mode: 'none' } };
      const once = { name: 'Seed order', schedule: { kind: 'at', at: '2026-12-01T12:00:00Z' }, payload: { kind: 'systemEvent', message: 'Order the seeds' }, sessionTarget: 'main' };

      it('is not brought again, and counted, adopt after adopt; one not edited is not', async () => {
        const { store, adopt, adds, list } = await adoptWorld('edited.sqlite', [daily, hourly, once]);
        list([]);
        expect(await adopt()).toEqual({ total: 3, carried: 3, failed: 0 });
        list([copyOf('c1', daily, adds()[0]!), copyOf('c2', hourly, adds()[1]!), copyOf('c3', once, adds()[2]!)]);
        // Adopted again, nothing edited: nothing said.
        expect(await adopt()).toEqual({ total: 3, carried: 3, failed: 0 });
        // Its prompt edited, and its schedule.
        rewrite('edited.sqlite', 's0', { ...daily, payload: { ...daily.payload, message: 'Write a shorter brief' } });
        rewrite('edited.sqlite', 's1', { ...hourly, schedule: { kind: 'every', everyMs: 7_200_000 } });
        expect(await adopt()).toEqual({ total: 3, carried: 3, failed: 0, changed: 2 });
        expect(await adopt()).toEqual({ total: 3, carried: 3, failed: 0, changed: 2 });
        expect(adds()).toHaveLength(3);
        // Its name, its description, its time of day, its zone, its kind: each is an edit.
        for (const job of [{ ...once, name: 'Seed orders' }, { ...once, description: 'Before the catalogue closes' },
          { ...once, schedule: { kind: 'at', at: '2026-12-02T12:00:00Z' } },
          { ...once, payload: { kind: 'agentTurn', message: 'Order the seeds' } }]) {
          rewrite('edited.sqlite', 's2', job);
          expect(await adopt(), JSON.stringify(job)).toEqual({ total: 3, carried: 3, failed: 0, changed: 3 });
        }
        rewrite('edited.sqlite', 's0', { ...daily, schedule: { ...daily.schedule, tz: 'America/Halifax' } });
        rewrite('edited.sqlite', 's2', once);
        expect(await adopt()).toEqual({ total: 3, carried: 3, failed: 0, changed: 2 });
        expect(adds()).toHaveLength(3);
      });

      it('what OpenClaw stamps on it, where it runs and who it goes to, and its time written as a number, are no edit', async () => {
        const { adopt, adds, list } = await adoptWorld('stamped.sqlite', [daily, once]);
        list([]);
        expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
        list([copyOf('c1', daily, adds()[0]!), copyOf('c2', once, adds()[1]!)]);
        rewrite('stamped.sqlite', 's0', { ...daily, id: 's0', enabled: true, state: { lastRunAtMs: 1_764_590_400_000, nextRunAtMs: 1_764_676_800_000, lastStatus: 'ok' },
          updatedAtMs: 1_764_590_400_000, sessionTarget: 'current', sessionKey: 'agent:garden-advisor:main', delivery: { mode: 'announce', channel: 'telegram', to: CHAT } });
        rewrite('stamped.sqlite', 's1', { ...once, schedule: { kind: 'at', atMs: Date.parse(once.schedule.at) }, payload: { kind: 'systemEvent', text: 'Order the seeds' } });
        expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
        expect(adds()).toHaveLength(2);
      });

      it('the fingerprint: a description is part of it, and an agent turn is one kind however it is written (HB-1200 review)', () => {
        const turn = { name: 'Daily brief', scheduleKind: 'cron', scheduleExpr: '0 8 * * *', payloadMessage: 'Write the brief' } as const;
        expect(sourceTaskFingerprint({ ...turn, description: 'For the kitchen' })).not.toBe(sourceTaskFingerprint({ ...turn, description: 'For the garden' }));
        expect(sourceTaskFingerprint({ ...turn, description: 'For the kitchen' })).not.toBe(sourceTaskFingerprint(turn));
        const kinds = [undefined, 'agentTurn', 'message'].map((payloadKind) => sourceTaskFingerprint({ ...turn, payloadKind }));
        expect(new Set(kinds).size).toBe(1);
        expect(sourceTaskFingerprint({ ...turn, payloadKind: 'systemEvent' })).not.toBe(kinds[0]);
        expect(sourceTaskFingerprint({ ...turn, payloadKind: 'command' })).not.toBe(kinds[0]);
        expect(sourceTaskFingerprint({ ...turn, payloadKind: 'command' })).not.toBe(sourceTaskFingerprint({ ...turn, payloadKind: 'systemEvent' }));
      });

      it('a record from before these were kept, or one an older release gave another copy since, is never counted', async () => {
        const { db, store, adopt, adds, list } = await adoptWorld('older-records.sqlite', [daily, hourly]);
        list([]);
        expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
        // s0's record from before the fingerprint; s1's copy replaced by an older release, which leaves the column as it was.
        db.prepare(`UPDATE adopt_carried_tasks SET fingerprint = NULL WHERE source_id = 's0'`).run();
        db.prepare(`UPDATE adopt_carried_tasks SET copy_id = 'c9' WHERE source_id = 's1'`).run();
        list([copyOf('c1', daily, adds()[0]!), copyOf('c9', hourly, adds()[1]!)]);
        rewrite('older-records.sqlite', 's0', { ...daily, name: 'Morning brief' });
        rewrite('older-records.sqlite', 's1', { ...hourly, name: 'Water the beds' });
        expect(await adopt()).toEqual({ total: 2, carried: 2, failed: 0 });
        expect(adds()).toHaveLength(2);
        expect(store.carriedTasks('a1').map((k) => k.fingerprint)).toEqual([undefined, carriedFp('c2')]);
      });

      it('one whose copy is gone is added as it is now, and is not counted after', async () => {
        const { store, adopt, adds, list } = await adoptWorld('edited-gone.sqlite', [daily]);
        list([]);
        expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
        const was = store.carriedTasks('a1')[0]!.fingerprint;
        const now = { ...daily, payload: { ...daily.payload, message: 'Write a shorter brief' } };
        rewrite('edited-gone.sqlite', 's0', now);
        // Its owner deleted the copy: the task comes over as it is now.
        list([]);
        expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
        expect(adds()).toHaveLength(2);
        expect(adds()[1]).toEqual(expect.arrayContaining(['--message', 'Write a shorter brief']));
        expect(store.carriedTasks('a1')).toEqual([{ sourceAgent: 'garden-advisor', sourceId: 's0', copyId: 'c2', fingerprint: carriedFp('c2') }]);
        expect(store.carriedTasks('a1')[0]!.fingerprint!.split(':')[1]).not.toBe(was!.split(':')[1]);
        list([copyOf('c2', now, adds()[1]!)]);
        expect(await adopt()).toEqual({ total: 1, carried: 1, failed: 0 });
      });
    });
  });
});
