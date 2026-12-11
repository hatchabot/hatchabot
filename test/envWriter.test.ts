import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unsetEnvVar, writeEnvVar } from '../src/ops/tailnet.js';
import { activeValues, syncEnvFile } from '../src/config/envFile.js';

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
