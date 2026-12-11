import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envSettings } from '../src/config/envCatalog.js';
import { embedDefault } from '../src/embedder/embedder.js';
import { channelHandlerTimeoutMs } from '../src/orchestrator/channels/channelTimeout.js';
import { upEveryMs } from '../src/orchestrator/coordination/afterRestart.js';

afterEach(() => vi.unstubAllEnvs());

it('reads the memory engine from the supplied environment or the current install', () => {
  vi.stubEnv('HATCHABOT_EMBED_DEFAULT', ' shared ');
  expect(embedDefault()).toBe('shared');
  expect(embedDefault({})).toBe('baked');
  expect(embedDefault({ HATCHABOT_EMBED_DEFAULT: 'SHARED' })).toBe('baked');
  vi.stubEnv('HATCHABOT_EMBED_DEFAULT', 'baked');
  expect(embedDefault({ HATCHABOT_EMBED_DEFAULT: ' shared ' })).toBe('shared');
  vi.stubEnv('HATCHABOT_EMBED_DEFAULT', '');
  expect(embedDefault()).toBe('baked');
});

it('reads the current fleet handler limit unless the caller supplies a value', () => {
  vi.stubEnv('HATCHABOT_CHANNEL_HANDLER_TIMEOUT_MS', ' 60000.5 ');
  expect(channelHandlerTimeoutMs()).toBe(60_001);
  expect(channelHandlerTimeoutMs('60000')).toBe(60_000);
  expect(channelHandlerTimeoutMs('60000.4')).toBe(60_000);
  for (const off of [' OFF ', '0', 'False', 'no']) {
    expect(channelHandlerTimeoutMs(off)).toBeUndefined();
  }
  for (const invalid of ['', 'bad', 'Infinity', '59999.9']) {
    expect(channelHandlerTimeoutMs(invalid)).toBe(1_800_000);
  }
  expect(channelHandlerTimeoutMs('99999999')).toBe(21_600_000);
  vi.stubEnv('HATCHABOT_CHANNEL_HANDLER_TIMEOUT_MS', 'off');
  expect(channelHandlerTimeoutMs(undefined)).toBeUndefined();
  vi.stubEnv('HATCHABOT_CHANNEL_HANDLER_TIMEOUT_MS', undefined);
  expect(channelHandlerTimeoutMs()).toBe(1_800_000);
});

it('reads the restart polling interval each time, using plain number conversion', () => {
  vi.stubEnv('HATCHABOT_READY_POLL_MS', undefined);
  expect(upEveryMs()).toBe(3000);
  vi.stubEnv('HATCHABOT_READY_POLL_MS', '');
  expect(upEveryMs()).toBe(0);
  vi.stubEnv('HATCHABOT_READY_POLL_MS', ' -1.5 ');
  expect(upEveryMs()).toBe(-1.5);
  vi.stubEnv('HATCHABOT_READY_POLL_MS', 'bad');
  expect(upEveryMs()).toBeNaN();
  vi.stubEnv('HATCHABOT_READY_POLL_MS', '250ms');
  expect(upEveryMs()).toBeNaN();
});

it('uses the catalogue default when restart polling is unset', () => {
  vi.stubEnv('HATCHABOT_READY_POLL_MS', undefined);
  const entry = envSettings.readyPollMs;
  const original = entry.default;
  try {
    entry.default = '4321';
    expect(upEveryMs()).toBe(4321);
  } finally { entry.default = original; }
});

it('reads restart polling from the running process even when the settings file differs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-poll-settings-'));
  try {
    const file = join(dir, 'settings');
    writeFileSync(file, 'HATCHABOT_READY_POLL_MS=7000\n');
    vi.stubEnv('HATCHABOT_ENV_FILE', file);
    vi.stubEnv('HATCHABOT_READY_POLL_MS', '250');
    expect(upEveryMs()).toBe(250);
    vi.stubEnv('HATCHABOT_READY_POLL_MS', undefined);
    expect(upEveryMs()).toBe(3000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
