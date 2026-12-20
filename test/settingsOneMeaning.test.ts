import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envSettings } from '../src/config/envCatalog.js';
import { clearLiveSettings, setLiveSetting } from '../src/config/liveSettings.js';
import { claudePlanAllowed } from '../src/config/claudePlan.js';
import { readSessionCookie } from '../src/api/signIn/sessionCookie.js';
import { identityConfigFromEnv } from '../src/api/signIn/identity.js';
import { createAppConfig } from '../src/orchestrator/reach/appConfig.js';
import { agentArchiveName, listBackups } from '../src/orchestrator/backups/backupFiles.js';
import { containerOf } from '../src/orchestrator/console/browser.js';
import * as embedder from '../src/embedder/embedder.js';
import { createMemorySearch } from '../src/orchestrator/memorySearch/memorySearch.js';
import { Store } from '../src/store/store.js';

/**
 * A setting read two ways after HB-1650's sixth folders (HB-1731): each reader
 * named there now reads it through its typed entry in the catalogue, so one
 * default, one parse and a live value over the inherited one hold everywhere.
 * Each case changes the catalogue's default or sets a live value, which a
 * reader of its own does not see. Names, addresses and keys are made up.
 */

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearLiveSettings();
});

/** Run `fn` with `entry`'s default set to `value`, then put it back. */
function withDefault<T>(entry: { default: string | null }, value: string, fn: () => T): T {
  const was = entry.default;
  entry.default = value;
  try { return fn(); } finally { entry.default = was; }
}

describe('HATCHABOT_PREFIX and HATCHABOT_IMAGE: empty is the default, as the scripts read them', () => {
  it('the catalogue reads unset or empty as the default, and anything else as written', () => {
    for (const [raw, prefix, image] of [
      [undefined, 'hatchabot', 'hatchabot-runtime:latest'],
      ['', 'hatchabot', 'hatchabot-runtime:latest'],
      ['house', 'house', 'house'],
      [' house ', ' house ', ' house '],
    ] as const) {
      const env = { HATCHABOT_PREFIX: raw, HATCHABOT_IMAGE: raw };
      expect(envSettings.prefix.read(env), JSON.stringify(raw)).toBe(prefix);
      expect(envSettings.image.read(env), JSON.stringify(raw)).toBe(image);
    }
  });

  it('a backup names an agent\'s archive with the prefix: empty is hatchabot\'s, missing the catalogue\'s, live over inherited', () => {
    const ref = 'docker://hatchabot-garden-a1b2c3d4';
    vi.stubEnv('HATCHABOT_PREFIX', '');
    expect(agentArchiveName(ref)).toBe('hatchabot-garden-a1b2c3d4-vol.tgz');
    vi.stubEnv('HATCHABOT_PREFIX', undefined);
    expect(withDefault(envSettings.prefix, 'example-default', () => agentArchiveName('docker://example-default-garden'))).toBe('example-default-garden-vol.tgz');
    vi.stubEnv('HATCHABOT_PREFIX', 'inherited');
    setLiveSetting('HATCHABOT_PREFIX', 'live');
    expect(agentArchiveName('docker://live-garden')).toBe('live-garden-vol.tgz');
  });

  it('a backup set names its volumes without the prefix the catalogue gives: empty is hatchabot\'s, missing the catalogue\'s, live over inherited', () => {
    const base = mkdtempSync(join(tmpdir(), 'hb-prefix-'));
    try {
      const set = join(base, '2026-11-02');
      mkdirSync(set);
      for (const f of ['hatchabot.sqlite', 'example-default-garden-vol.tgz', 'live-kitchen-vol.tgz', 'agentclaw-vol-0123.tgz', 'hatchabot-porch-vol.tgz']) writeFileSync(join(set, f), '');
      const names = () => listBackups(base, { others: true })[0]!.volumes.map((v) => v.name);
      vi.stubEnv('HATCHABOT_PREFIX', '');
      expect(names()).toEqual(['example-default-garden-vol', 'live-kitchen-vol', 'porch-vol', 'vol-0123']);
      vi.stubEnv('HATCHABOT_PREFIX', undefined);
      expect(withDefault(envSettings.prefix, 'example-default', names)).toEqual(['garden-vol', 'hatchabot-porch-vol', 'live-kitchen-vol', 'vol-0123']);
      vi.stubEnv('HATCHABOT_PREFIX', 'inherited');
      setLiveSetting('HATCHABOT_PREFIX', 'live');
      expect(names()).toEqual(['example-default-garden-vol', 'hatchabot-porch-vol', 'kitchen-vol', 'vol-0123']);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('a browser\'s container is named with the catalogue\'s prefix: empty is hatchabot\'s, missing the catalogue\'s, live over inherited', () => {
    const legacy = 'docker://0123456789abcdef';
    vi.stubEnv('HATCHABOT_PREFIX', '');
    expect(containerOf('docker://hatchabot-garden-a1b2c3d4')).toBe('hatchabot-garden-a1b2c3d4');
    expect(containerOf(legacy)).toBe('agentclaw-0123456789ab');
    vi.stubEnv('HATCHABOT_PREFIX', undefined);
    expect(withDefault(envSettings.prefix, 'example-default', () => containerOf(legacy))).toBe('example-default-0123456789ab');
    vi.stubEnv('HATCHABOT_PREFIX', 'inherited');
    setLiveSetting('HATCHABOT_PREFIX', 'live');
    expect(containerOf(legacy)).toBe('live-0123456789ab');
  });

  it('the memory search service\'s door runs the fleet image the service started with, not a later HATCHABOT_IMAGE', () => {
    const made = vi.spyOn(embedder, 'EmbedderService');
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    for (const later of ['registry.example.org/later/runtime:latest', '']) {
      vi.stubEnv('HATCHABOT_IMAGE', later);
      const ms = createMemorySearch({
        store, secrets: {} as never, providerFor: () => ({}) as never, trace: () => () => {},
        dataDir: mkdtempSync(join(tmpdir(), 'hb-image-')), defaultBase: 'registry.example.org/house/runtime:2026.9.8',
        isInFlight: () => false, lastActiveFor: async () => undefined, kickRebuild: () => true, warn: () => {},
      });
      ms.stop();
    }
    expect(made.mock.calls.map(([o]) => o.runtimeImage)).toEqual(['registry.example.org/house/runtime:2026.9.8', 'registry.example.org/house/runtime:2026.9.8']);
  });
});

describe('HATCHABOT_MANAGED_BY: who runs a hosted install, read through the catalogue', () => {
  it('a Claude plan is refused on a hosted install the catalogue names, and blank is none', () => {
    expect(claudePlanAllowed({})).toBe(true);
    expect(withDefault(envSettings.managedBy, ' Example Hosting ', () => claudePlanAllowed({}))).toBe(false);
    expect(withDefault(envSettings.managedBy, ' Example Hosting ', () => claudePlanAllowed({ HATCHABOT_MANAGED_ALLOW_CLAUDE_PLAN: '1' }))).toBe(true);
    expect(claudePlanAllowed({ HATCHABOT_MANAGED_BY: '   ' })).toBe(true);
    vi.stubEnv('HATCHABOT_MANAGED_BY', undefined);
    setLiveSetting('HATCHABOT_MANAGED_BY', 'Example Hosting');
    expect(claudePlanAllowed()).toBe(false);
  });

  it('a hosted install the catalogue names takes no plain session cookie over HTTPS; a home install does', () => {
    const plain = 'hatchabot_session=made-up-session';
    expect(readSessionCookie(plain, true, {})).toEqual({ value: 'made-up-session', plainOverHttps: true });
    expect(withDefault(envSettings.managedBy, 'Example Hosting', () => readSessionCookie(plain, true, {}))).toBeUndefined();
    expect(readSessionCookie(plain, true, { HATCHABOT_MANAGED_BY: '  ' })).toEqual({ value: 'made-up-session', plainOverHttps: true });
    vi.stubEnv('HATCHABOT_MANAGED_BY', undefined);
    setLiveSetting('HATCHABOT_MANAGED_BY', 'Example Hosting');
    expect(readSessionCookie(plain, true)).toBeUndefined();
  });
});

describe('Google sign-in: the verifier takes the project and key the page is handed', () => {
  const page = () => createAppConfig({
    authMode: () => 'identity', countLocalAccounts: () => 1, localAccountsOn: () => true, loopbackIsRemote: () => false,
    rebuildsAtOnce: () => 6, appUrl: () => 'http://box.example:8080', linkUrl: () => undefined,
  }).view(false).identity as { projectId?: string; apiKey?: string };
  const same = () => {
    const shown = page();
    expect(identityConfigFromEnv()).toEqual({ projectId: shown.projectId ?? '', apiKey: shown.apiKey });
  };

  it('unset, inherited, from the catalogue and live, the two say the same', () => {
    vi.stubEnv('HATCHABOT_GCP_PROJECT', undefined);
    vi.stubEnv('HATCHABOT_IDENTITY_API_KEY', undefined);
    same();
    expect(identityConfigFromEnv()).toEqual({ projectId: '', apiKey: undefined });
    withDefault(envSettings.gcpProject, 'example-default-project', () => withDefault(envSettings.identityApiKey, 'made-up-default-key', same));
    expect(withDefault(envSettings.gcpProject, 'example-default-project', () => identityConfigFromEnv().projectId)).toBe('example-default-project');
    vi.stubEnv('HATCHABOT_GCP_PROJECT', 'example-household');
    vi.stubEnv('HATCHABOT_IDENTITY_API_KEY', ' made-up-key ');
    same();
    setLiveSetting('HATCHABOT_GCP_PROJECT', 'example-live-project');
    setLiveSetting('HATCHABOT_IDENTITY_API_KEY', undefined);
    same();
    expect(identityConfigFromEnv()).toEqual({ projectId: 'example-live-project', apiKey: undefined });
  });
});
