// Both the injected routes and the server child get the same private machine paths.
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

export const fixtureHostname = 'home-server';

// Pino reads the CJS builtin at import. The hosts route uses its named ESM export.
export function installFixtureHostname() {
  const original = os.hostname;
  os.hostname = () => fixtureHostname;
  syncBuiltinESMExports();
  return () => { os.hostname = original; syncBuiltinESMExports(); };
}

export function fixtureEnvironment(home) {
  const workspace = join(home, 'workspace-garden-notes');
  const config = join(home, 'openclaw.json');
  mkdirSync(workspace);
  writeFileSync(config, JSON.stringify({ agents: { list: [{ id: 'garden-notes', workspace }] } }));
  return {
    HOME: home, TMPDIR: home, PATH: join(home, 'bin'), NODE_ENV: 'test', NODE_V8_COVERAGE: '',
    OPENCLAW_CONFIG: config, OPENCLAW_CONFIG_PATH: config, OPENCLAW_STATE_DIR: home,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home,
    HATCHABOT_ENV_FILE: join(home, 'settings'), HATCHABOT_BACKUP_DIR: join(home, 'backups'),
    HATCHABOT_DB: join(home, 'fleet.sqlite'), DOCKER_HOST: 'unix://' + join(home, 'no-docker'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
  };
}
