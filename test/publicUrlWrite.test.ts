import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePublicUrl } from '../src/ops/tailnet.js';
import { sourceSettings, systemdSetting } from './helpers/serviceSettings.js';

/**
 * Writing the public address into .env. It is the operator's file: the rules
 * are replace a placeholder, never clobber a real choice, and never leave it
 * half-written.
 */
const env = (body: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-env-'));
  const p = join(dir, '.env');
  writeFileSync(p, body, { mode: 0o600 });
  return p;
};
const URL_ = 'https://laptop.tailnet-example.ts.net';

describe('writing HATCHABOT_PUBLIC_URL', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'linux' }); });
  afterEach(() => { Object.defineProperty(process, 'platform', platform); });

  it('appends when there is no line, keeping everything else', async () => {
    const p = env('HATCHABOT_SECRET_KEY=abc\nPORT=8080\n');
    const out = await writePublicUrl(p, URL_);
    expect(out).toMatchObject({ ok: true, replaced: false });
    const body = readFileSync(p, 'utf8');
    expect(body).toContain('HATCHABOT_SECRET_KEY=abc');
    expect(body).toContain(`HATCHABOT_PUBLIC_URL=${URL_}`);
    expect(statSync(p).mode & 0o777).toBe(0o600); // still not world-readable
  });

  it('keeps the commented placeholder setup-host.sh writes and adds a live assignment', async () => {
    const p = env('PORT=8080\n# HATCHABOT_PUBLIC_URL=http://<this-machine>.<tailnet>.ts.net:8080\n');
    const out = await writePublicUrl(p, URL_);
    expect(out).toMatchObject({ ok: true, replaced: false });
    const body = readFileSync(p, 'utf8');
    expect(systemdSetting(p, 'HATCHABOT_PUBLIC_URL')).toBe(URL_);
    expect(body.split('\n')).toContain('# HATCHABOT_PUBLIC_URL=http://<this-machine>.<tailnet>.ts.net:8080');
  });

  describe('when launchd sources the settings (HB-1908)', () => {
    beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'darwin' }); });

    it('updates the last exported loopback address and keeps the example', async () => {
      const example = '# HATCHABOT_PUBLIC_URL=https://example.org';
      const p = env(`${example}\nHATCHABOT_PUBLIC_URL=https://earlier.example.org\n  export HATCHABOT_PUBLIC_URL="http://localhost:8080" # local\n`);
      expect(await writePublicUrl(p, URL_)).toMatchObject({ ok: true, replaced: true });
      const saved = readFileSync(p, 'utf8');
      expect(sourceSettings(p, 'HATCHABOT_PUBLIC_URL')).toBe(URL_);
      expect(saved.split('\n')).toContain(example);
    });

    it('preserves a chosen address in a later export', async () => {
      const original = 'HATCHABOT_PUBLIC_URL=http://localhost\nexport HATCHABOT_PUBLIC_URL=https://chosen.example.org\n';
      const p = env(original);
      expect(await writePublicUrl(p, URL_)).toMatchObject({ ok: false, error: expect.stringContaining('already sets') });
      expect(readFileSync(p, 'utf8')).toBe(original);
    });

    it.each([
      ['export "HATCHABOT_PUBLIC_URL=http://localhost"', '', 1],
      ['export OTHER=1 HATCHABOT_PUBLIC_URL=http://localhost', 'PORT=8080\n\n# address\n', 4],
    ] as const)(
      'refuses %s and identifies its line', async (statement, prefix, line) => {
        const original = `${prefix}${statement}\n`;
        const p = env(original);
        expect(await writePublicUrl(p, URL_)).toMatchObject({ ok: false, error: expect.stringMatching(new RegExp(`line ${line}\\b`)) });
        expect(readFileSync(p, 'utf8')).toBe(original);
      },
    );
  });

  it('keeps the chosen systemd address on a CRLF line after an LF example (HB-1908)', async () => {
    const original = '# HATCHABOT_PUBLIC_URL=http://localhost\nHATCHABOT_PUBLIC_URL=https://chosen.example.org\r\n';
    const p = env(original);
    expect(await writePublicUrl(p, URL_)).toMatchObject({ ok: false, error: expect.stringContaining('already sets') });
    expect(readFileSync(p, 'utf8')).toBe(original);
  });

  it('replaces a localhost value, which was never a public address', async () => {
    const p = env('HATCHABOT_PUBLIC_URL=http://localhost:8080\n');
    expect(await writePublicUrl(p, URL_)).toMatchObject({ ok: true, replaced: true });
    expect(readFileSync(p, 'utf8')).toContain(`HATCHABOT_PUBLIC_URL=${URL_}`);
  });

  it.each(['https://hatchabot.example.com', ['https://localhost:label', 'chosen.example.org'].join('@'), 'http://chosen.example.org'])(
    'refuses to overwrite the chosen address %s', async address => {
      const original = `HATCHABOT_PUBLIC_URL=${address}\n`;
      const p = env(original);
      const out = await writePublicUrl(p, URL_);
      expect(out.ok).toBe(false);
      expect(out.error).toContain('already sets');
      expect(readFileSync(p, 'utf8')).toBe(original);
    },
  );

  it('takes an address with a port: Hatchabot served beside another program, by the setup guide\'s own command (HB-2183)', async () => {
    const p = env('PORT=8080\n');
    expect(await writePublicUrl(p, `${URL_}:8444`)).toMatchObject({ ok: true, replaced: false });
    expect(systemdSetting(p, 'HATCHABOT_PUBLIC_URL')).toBe(`${URL_}:8444`);
  });

  it('refuses a url that is not one, and says when there is no .env', async () => {
    const p = env('PORT=8080\n');
    for (const not of ['http://localhost:8080', `${URL_}:`, `${URL_}:port`, `${URL_}:8444/app`, `${URL_}:8444\nHATCHABOT_AUTH=password`]) {
      expect((await writePublicUrl(p, not)).ok, not).toBe(false);
    }
    expect((await writePublicUrl(join(p, 'nope'), URL_)).ok).toBe(false);
  });
});
