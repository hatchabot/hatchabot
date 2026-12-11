import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { verifyPublicSettingsOff } from '../src/ops/publicSettings.js';

const dir = mkdtempSync(join(tmpdir(), 'public-settings-'));
const settings = join(dir, 'service-settings');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('the systemd reader distinguishes a cleared file from a surviving legacy assignment', async () => {
  writeFileSync(settings, 'PORT=8080\rAGENTCLAW_PUBLIC_ACCESS = "funnel"\r');
  await expect(verifyPublicSettingsOff(settings, 'linux')).rejects.toMatchObject({ code: 'EBUSY' });
  writeFileSync(settings, '# AGENTCLAW_PUBLIC_ACCESS=funnel\n');
  await expect(verifyPublicSettingsOff(settings, 'linux')).resolves.toBeUndefined();
});

it('the launchd reader recognizes exported switch settings and declines shell logic', async () => {
  writeFileSync(settings, '# a comment\nHATCHABOT_BIND="two words"\n');
  await expect(verifyPublicSettingsOff(settings, 'darwin')).resolves.toBeUndefined();
  writeFileSync(settings, 'export AGENTCLAW_PUBLIC_ACCESS="funnel"\n');
  await expect(verifyPublicSettingsOff(settings, 'darwin')).rejects.toMatchObject({ code: 'EBUSY' });
  writeFileSync(settings, 'OPTIND=1\n');
  await expect(verifyPublicSettingsOff(settings, 'darwin')).rejects.toMatchObject({ code: 'ENOTSUP' });
  writeFileSync(settings, 'source another-settings-file\n');
  await expect(verifyPublicSettingsOff(settings, 'darwin')).rejects.toMatchObject({ code: 'ENOTSUP' });
});

it('an unknown reader verdict leaves cleanup incomplete', async () => {
  const silent = join(dir, 'silent-reader');
  writeFileSync(silent, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(settings, '');
  await expect(verifyPublicSettingsOff(settings, 'linux', silent)).rejects.toMatchObject({ code: 'EIO' });
});
