import { env } from 'node:process';
import { env as importedEnv } from 'process';
import * as nodeProcess from 'node:process';

const localEnv = nodeProcess.env;
const { PORT: aliasedPort } = localEnv;
const { PATH } = process.env;

const record = { PORT: 1234 };
export const reads = [env.PORT, importedEnv['PORT'], record.PORT, aliasedPort, PATH];

export function destructured() {
  const { env } = process;
  return env.PORT;
}

export function unrelated(env: { PORT: number }, process: { env: { PORT: number } }) {
  const host = process;
  return [env.PORT, process.env.PORT, host.env.PORT];
}

export function aliasedProcess() {
  const host = process;
  const alias = host;
  return [host.env.HATCHABOT_READY_POLL_MS, alias.env.PORT];
}

export const badges = global.process.env.HATCHABOT_COST_BADGES;

export function unrelatedGlobal(global: { process: { env: { PORT: number } } }) {
  return global.process.env.PORT;
}

export function writes(key: string) {
  process.env.EXAMPLE = 'one';
  delete process.env.EXAMPLE;
  Object.assign(process.env, { EXAMPLE: 'two' });
  process['env'][key] = 'three';
  global.process.env.EXAMPLE = 'four';
  global['process'].env[key] ??= 'five';
  importedEnv[key] = 'six';
  const alias = localEnv;
  Object['assign'](alias, { EXAMPLE: 'seven' });
}

export function asserted(env = process.env) {
  Object.assign((env as NodeJS.ProcessEnv), { EXAMPLE: 'one' });
  Object.assign(({ ...env } as NodeJS.ProcessEnv), { EXAMPLE: 'copy' });
}

export function writesCopy() {
  const copy = { env: {} as Record<string, string> };
  copy.env.EXAMPLE = 'one';
  Object.assign(copy.env, { EXAMPLE: 'two' });
}
