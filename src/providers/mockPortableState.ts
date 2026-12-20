import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { readSetting } from '../config/liveSettings.js';
import { portableArchiveArgs, portableArchiveProblem } from './portableConfig.js';
import { ProviderError, type PortableCopyConfig } from './provider.js';

const exec = promisify(execFile);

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
    const result = await exec(process.execPath, portableArchiveArgs(volume, copy, measure), { ...opts, encoding: 'buffer' });
    return result.stdout;
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    const message = portableArchiveProblem((err as { stderr?: Buffer }).stderr);
    throw new ProviderError(message, message);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
