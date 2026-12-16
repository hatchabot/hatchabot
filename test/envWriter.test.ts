import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unsetEnvVar, writeEnvVar } from '../src/ops/tailnet.js';
import { activeValues, syncEnvFile, syncEnvText } from '../src/config/envFile.js';

// Run something once a writer's copy is written, before that copy goes over the file (HB-1753).
const staged = vi.hoisted(() => ({ then: undefined as undefined | ((copy: string) => void) }));
// Interleave an independent editor at the last possible instant.
const atRename = vi.hoisted(() => ({ edit: undefined as ((target: string) => void) | undefined }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, renameSync: (...args: Parameters<typeof fs.renameSync>) => {
    atRename.edit?.(String(args[1]));
    fs.renameSync(...args);
  } };
});
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
    await fs.writeFile(...args);
    if (typeof args[0] === 'string' && args[0].includes('.tmp-')) staged.then?.(args[0]);
  } };
});
afterEach(() => { staged.then = undefined; atRename.edit = undefined; });

/** The app writes settings into .env (Settings → Hosts → Defaults, rebuild policy): the line in force is the one it changes. */
describe('writeEnvVar', () => {
  it('writes the last uncommented line (the one systemd reads), drops earlier live duplicates, leaves comments', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'hb-env-')), '.env');
    writeFileSync(f, ['# HATCHABOT_AGENT_MEMORY=3g', 'HATCHABOT_AGENT_MEMORY=2g', 'OTHER=1', 'HATCHABOT_AGENT_MEMORY=4g', ''].join('\n'));
    expect((await writeEnvVar(f, 'HATCHABOT_AGENT_MEMORY', '6g', () => true)).ok).toBe(true);
    const out = readFileSync(f, 'utf8').split('\n');
    expect(out.filter((l) => /^HATCHABOT_AGENT_MEMORY=/.test(l))).toEqual(['HATCHABOT_AGENT_MEMORY=6g']);
    expect(out).toContain('# HATCHABOT_AGENT_MEMORY=3g');
    expect(out).toContain('OTHER=1');
  });
  it.each([
    ['double quotes', '"first\nHATCHABOT_PUBLIC_INVITED_ONLY=1\nlast"'],
    ['quote after an escaped space and hash', 'prefix\\ #"first\r\nHATCHABOT_PUBLIC_INVITED_ONLY=1\r\nlast"'],
    ['CRLF double quotes', '"first\r\nHATCHABOT_PUBLIC_INVITED_ONLY=1\r\nlast"'],
    ['ANSI quotes', "$'first\\'s line\nHATCHABOT_PUBLIC_INVITED_ONLY=1\nlast'"],
  ])('preserves multiline %s when clearing a pair of switch names', async (_style, value) => {
    const f = join(mkdtempSync(join(tmpdir(), 'hb-env-')), 'settings');
    const text = 'OTHER=' + value + '\nAGENTCLAW_PUBLIC_INVITED_ONLY=1\n';
    writeFileSync(f, text);
    expect(await unsetEnvVar(f, 'HATCHABOT_PUBLIC_INVITED_ONLY', 'AGENTCLAW_PUBLIC_INVITED_ONLY')).toMatchObject({ ok: false });
    expect(readFileSync(f, 'utf8')).toBe(text);
  });
  it('can edit a file whose single-line value ends in an escaped space', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'hb-env-')), 'settings');
    const other = 'OTHER=one\\ \n';
    writeFileSync(f, other + 'SWITCH=1\n');
    expect(await unsetEnvVar(f, 'SWITCH')).toMatchObject({ ok: true });
    expect(readFileSync(f, 'utf8')).toBe(other + '# SWITCH=1\n');
    expect(await writeEnvVar(f, 'OTHER', 'two', () => true)).toMatchObject({ ok: true, replaced: true });
    expect(readFileSync(f, 'utf8')).toBe('OTHER=two\n# SWITCH=1\n');
  });
  it('refuses a write to either assignment of a shared export and can still edit an unrelated line', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'hb-env-')), 'settings');
    const shared = 'export PORT=8181 "SWITCH=1"\r\n';
    writeFileSync(f, shared + 'OTHER=0\n');
    for (const name of ['PORT', 'SWITCH']) {
      expect(await writeEnvVar(f, name, '2', () => true)).toMatchObject({ ok: false, error: expect.stringMatching(/export/i) });
      expect(readFileSync(f, 'utf8')).toBe(shared + 'OTHER=0\n');
    }
    expect(await writeEnvVar(f, 'OTHER', '2', () => true)).toMatchObject({ ok: true });
    expect(readFileSync(f, 'utf8')).toBe(shared + 'OTHER=2\n');
  });
  it('with only a commented example, fills that line in; with nothing, appends', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'hb-env-')), '.env');
    writeFileSync(f, '# HATCHABOT_EMBEDDER_MEMORY=2g\n');
    await writeEnvVar(f, 'HATCHABOT_EMBEDDER_MEMORY', '3g', () => true);
    expect(readFileSync(f, 'utf8')).toBe('HATCHABOT_EMBEDDER_MEMORY=3g\n');
    await writeEnvVar(f, 'HATCHABOT_FILES_MB_SLACK', '25', () => true, 'a note');
    expect(readFileSync(f, 'utf8')).toMatch(/# a note\nHATCHABOT_FILES_MB_SLACK=25\n/);
  });
  it('two settings saved at once both land, and no staging file is left behind (#160)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-env-'));
    const f = join(dir, '.env');
    writeFileSync(f, 'HATCHABOT_PORT=8080\nHATCHABOT_REBUILD_POLICY=ask\n');
    // A stale `.env.tmp` from an old release must not be renamed into place.
    writeFileSync(`${f}.tmp`, 'STALE=1\n');
    const results = await Promise.all([
      writeEnvVar(f, 'HATCHABOT_REBUILD_CONCURRENCY', '2', () => true),
      writeEnvVar(f, 'HATCHABOT_REBUILD_POLICY', 'auto', () => true),
      writeEnvVar(f, 'HATCHABOT_DRILL_EVERY', 'weekly', () => true),
      unsetEnvVar(f, 'HATCHABOT_PORT'),
      syncEnvFile(f),
    ]);
    expect(results.slice(0, 4).every((r) => (r as { ok: boolean }).ok)).toBe(true);
    const env = activeValues(readFileSync(f, 'utf8'));
    expect(env.get('HATCHABOT_REBUILD_CONCURRENCY')).toBe('2');
    expect(env.get('HATCHABOT_REBUILD_POLICY')).toBe('auto');
    expect(env.get('HATCHABOT_DRILL_EVERY')).toBe('weekly');
    expect(env.has('HATCHABOT_PORT')).toBe(false);
    expect(env.has('STALE')).toBe(false);
    expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });
});

/**
 * A save from the app (the public-access switch, a tailnet setting, the
 * machine's defaults) never puts its copy over a file changed by hand since
 * it read it: it reads again and makes its change on what is there (HB-1758).
 */
describe('writeEnvVar and unsetEnvVar with the file changed under them (HB-1758)', () => {
  it('a hand edit made between the read and the rename survives, and the public-access switch still writes what it wrote', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-env-'));
    const f = join(dir, '.env');
    writeFileSync(f, 'HATCHABOT_HIBERNATE_AFTER=36h\nOTHER=1\n', { mode: 0o600 });
    staged.then = () => { staged.then = undefined; writeFileSync(f, 'HATCHABOT_HIBERNATE_AFTER=12h\nOTHER=1\n'); };
    expect(await writeEnvVar(f, 'HATCHABOT_PUBLIC_ACCESS', 'funnel', () => true, 'Written by Hatchabot: public access (docs/public-access.md).'))
      .toEqual({ ok: true, replaced: false });
    expect(readFileSync(f, 'utf8')).toBe('HATCHABOT_HIBERNATE_AFTER=12h\nOTHER=1\n\n# Written by Hatchabot: public access (docs/public-access.md).\nHATCHABOT_PUBLIC_ACCESS=funnel\n');
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('documents the final rename window for an independent edit (HB-1761)', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'hb-env-')), 'settings');
    writeFileSync(file, 'OTHER=first\n');
    const edit = vi.fn((target: string) => {
      expect(target).toBe(file);
      writeFileSync(target, 'OTHER=last\n');
      expect(readFileSync(target, 'utf8')).toBe('OTHER=last\n');
    });
    atRename.edit = edit;
    expect(await writeEnvVar(file, 'SWITCH', '1', () => true)).toMatchObject({ ok: true });
    expect(edit).toHaveBeenCalledTimes(1);
    expect(activeValues(readFileSync(file, 'utf8'))).toEqual(new Map([['OTHER', 'first'], ['SWITCH', '1']]));
  });

  it('Off keeps a hand edit made meanwhile too, and still takes its settings out of force', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-env-'));
    const f = join(dir, '.env');
    writeFileSync(f, 'HATCHABOT_PUBLIC_ACCESS=funnel\nHATCHABOT_HIBERNATE_AFTER=36h\n', { mode: 0o600 });
    staged.then = () => { staged.then = undefined; writeFileSync(f, 'HATCHABOT_PUBLIC_ACCESS=funnel\nHATCHABOT_HIBERNATE_AFTER=12h\n'); };
    expect(await unsetEnvVar(f, 'HATCHABOT_PUBLIC_ACCESS')).toEqual({ ok: true });
    expect(readFileSync(f, 'utf8')).toBe('# HATCHABOT_PUBLIC_ACCESS=funnel\nHATCHABOT_HIBERNATE_AFTER=12h\n');
    expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('a hand edit that reaches the line being saved is read again by its rules: a value somebody chose is not written over', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'hb-env-')), '.env');
    writeFileSync(f, 'OTHER=1\n', { mode: 0o600 });
    staged.then = () => { staged.then = undefined; writeFileSync(f, 'OTHER=1\nHATCHABOT_PUBLIC_URL=https://chosen.example.org\n'); };
    expect(await writeEnvVar(f, 'HATCHABOT_PUBLIC_URL', 'https://hatchabot.example.org', (cur) => cur.startsWith('http://localhost')))
      .toMatchObject({ ok: false, error: expect.stringMatching(/already sets HATCHABOT_PUBLIC_URL=https:\/\/chosen\.example\.org/) });
    expect(readFileSync(f, 'utf8')).toBe('OTHER=1\nHATCHABOT_PUBLIC_URL=https://chosen.example.org\n');
  });

  it('leaves a file that changes at every try as it is, says so, and leaves no copy beside it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-env-'));
    const f = join(dir, '.env');
    writeFileSync(f, 'HATCHABOT_HIBERNATE_AFTER=1h\n', { mode: 0o600 });
    let edits = 0;
    staged.then = () => { edits++; writeFileSync(f, `HATCHABOT_HIBERNATE_AFTER=${edits + 1}h\n`); };
    expect(await writeEnvVar(f, 'HATCHABOT_PUBLIC_INVITED_ONLY', '1', () => true))
      .toMatchObject({ ok: false, code: 'EAGAIN', error: expect.stringMatching(/kept changing/) });
    expect(edits).toBe(3);
    expect(readFileSync(f, 'utf8')).toBe('HATCHABOT_HIBERNATE_AFTER=4h\n');
    expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });
});

/** The start's tidy (syncEnvFile) never puts its copy over a file changed since it read it (HB-1753). */
describe('syncEnvFile with the file changed under it', () => {
  it('puts in order what it finds after a change by hand, which stays as changed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-env-'));
    const f = join(dir, '.env');
    writeFileSync(f, 'HATCHABOT_PUBLIC_ACCESS=funnel\nHATCHABOT_HIBERNATE_AFTER=36h\n', { mode: 0o600 });
    staged.then = () => { staged.then = undefined; writeFileSync(f, 'HATCHABOT_HIBERNATE_AFTER=12h\n'); };
    expect(await syncEnvFile(f)).toMatchObject({ changed: true });
    const text = readFileSync(f, 'utf8');
    expect(activeValues(text)).toEqual(new Map([['HATCHABOT_HIBERNATE_AFTER', '12h']]));
    expect(syncEnvText(text)).toEqual({ ok: true, changed: false });
    expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });
  it('leaves a file that changes at every try as it is, says so, and leaves no copy beside it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-env-'));
    const f = join(dir, '.env');
    writeFileSync(f, 'HATCHABOT_HIBERNATE_AFTER=1h\n', { mode: 0o600 });
    let edits = 0;
    staged.then = () => { edits++; writeFileSync(f, `HATCHABOT_HIBERNATE_AFTER=${edits + 1}h\n`); };
    const r = await syncEnvFile(f);
    expect(r).toMatchObject({ changed: false, error: expect.stringMatching(/kept changing while it was being put in order/) });
    expect(edits).toBe(3);
    expect(readFileSync(f, 'utf8')).toBe('HATCHABOT_HIBERNATE_AFTER=4h\n');
    expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
    // Nor a dated copy of a file it never replaced: those hold every secret, and only the newest three are kept.
    expect(readdirSync(dir).filter((n) => n.includes('.bak-'))).toEqual([]);
  });
  it('leaves a dated copy another tidy wrote at the same second as it was, when its own try is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-env-'));
    const f = join(dir, '.env');
    writeFileSync(f, 'HATCHABOT_HIBERNATE_AFTER=1h\n', { mode: 0o600 });
    const now = new Date('2026-12-11T10:20:30.400Z');
    const theirs = `${f}.bak-20261211T102030Z`;
    writeFileSync(theirs, 'HATCHABOT_HIBERNATE_AFTER=0h\n', { mode: 0o600 });
    let edits = 0;
    staged.then = () => { edits++; writeFileSync(f, `HATCHABOT_HIBERNATE_AFTER=${edits + 1}h\n`); };
    expect(await syncEnvFile(f, now)).toMatchObject({ changed: false, error: expect.stringMatching(/kept changing/) });
    expect(readFileSync(theirs, 'utf8')).toBe('HATCHABOT_HIBERNATE_AFTER=0h\n');
    expect(readdirSync(dir).filter((n) => n.includes('.bak-'))).toEqual(['.env.bak-20261211T102030Z']);
  });
});
