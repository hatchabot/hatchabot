import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { readSetting } from '../config/liveSettings.js';
import { portableArchiveArgs, portableArchiveProblem, PORTABLE_CONFIG_OUTSIDE } from './portableConfig.js';
import { gatewayPathsOf, portableConfig } from './gatewayConfigPath.js';
import { ProviderError, type PortableCopyConfig } from './provider.js';

const exec = promisify(execFile);

/**
 * Hatchabot's settings file read as the provider reads it (portableConfig,
 * HB-1855): a mock agent runs as built, its setting in its environment, on the
 * modern mount. The helper is told the file by its place on the volume.
 */
function builtSetting(copy: PortableCopyConfig): PortableCopyConfig {
  const env = { HOME: '/home/node', OPENCLAW_CONFIG_PATH: copy.selector };
  const config = portableConfig(gatewayPathsOf(env, [{ Destination: '/home/node', Type: 'volume', Name: 'mock' }], 'mock'), copy.selector);
  if ('refused' in config) throw new ProviderError(PORTABLE_CONFIG_OUTSIDE, PORTABLE_CONFIG_OUTSIDE);
  return { ...copy, selector: config.selector };
}

/** The mock holds imported volumes compressed. Stage ordinary files in a private directory
 * and run the same archive program as Docker. Other tar entry types require Docker isolation. */
export async function mockPortableState(data: Buffer, copy: PortableCopyConfig, measure: boolean | 'inspect', signal?: AbortSignal): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'mock-portable-'));
  try {
    const volume = join(dir, 'volume'), input = join(dir, 'source.tgz');
    await mkdir(volume);
    await writeFile(input, data, { mode: 0o600 });
    const env = { HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin', LC_ALL: 'C' };
    const opts = { cwd: dir, env, signal, timeout: 120_000, maxBuffer: 256 * 1024 * 1024 };
    const { stdout } = await exec('tar', ['--numeric-owner', '-tzvf', input], opts);
    let total = 0;
    const limit = (Number(readSetting('HATCHABOT_IMPORT_MAX_GB')) || 8) * 2 ** 30;
    for (const line of stdout.trimEnd().split('\n')) {
      if (!line) continue;
      // GNU tar lists uid/gid together. BSD tar prints the link count, uid and gid separately.
      const match = /^[-d]\S*\s+(?:\d+\/\d+|\d+\s+\d+\s+\d+)\s+(\d+)\s/.exec(line);
      if (!match || (total += Number(match[1])) > limit) throw new ProviderError('unsupported mock archive', 'This volume needs Docker to make a portable copy.');
    }
    await exec('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', input, '-C', volume], opts);
    const result = await exec(process.execPath, portableArchiveArgs(volume, builtSetting(copy), measure), { ...opts, encoding: 'buffer' });
    return result.stdout;
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    const message = portableArchiveProblem((err as { stderr?: Buffer }).stderr);
    throw new ProviderError(message, message);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
