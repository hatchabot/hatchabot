import { afterEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { portableArchiveArgs, portableArchiveProblem } from '../src/providers/portableConfig.js';
import { pathEntry, scriptEnv } from './helpers/scriptEnv.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); });

it.each([
  ['inspect', 'vacuum'], [true, 'vacuum'], [false, 'vacuum'], [false, 'copy'], [false, 'unreadable'],
  ['inspect', 'directory'], ['inspect', 'config'], ['inspect', 'backup'], [false, 'quota'],
] as const)('portable archive (%s) identifies the failed staging operation (%s)', (measure, failure) => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-pairing-space-'));
  dirs.push(dir);
  const volume = join(dir, 'volume'), bin = join(dir, 'bin');
  mkdirSync(bin);
  mkdirSync(join(volume, 'state'), { recursive: true });
  const db = new DatabaseSync(join(volume, 'state', 'openclaw.sqlite'));
  db.exec('CREATE TABLE notes (note TEXT)');
  db.close();
  writeFileSync(join(volume, 'openclaw.json'), '{}');
  const shim = join(dir, 'fault.cjs');
  writeFileSync(shim, failure === 'vacuum' ? `
    const proto = require('node:sqlite').DatabaseSync.prototype;
    const exec = proto.exec;
    proto.exec = function(sql) {
      if (sql === 'VACUUM') throw Object.assign(Error('staging failed'), { errcode: 13 });
      return exec.call(this, sql);
    };
  ` : failure === 'backup' ? `
    require('node:sqlite').backup = async () => { throw Object.assign(Error('backup failed'), { errcode: 13 }); };
  ` : failure === 'config' ? `
    const fs = require('node:fs'), write = fs.writeFileSync;
    fs.writeFileSync = (name, ...args) => {
      if (typeof name === 'string' && name.endsWith('openclaw.json')) throw Object.assign(Error('quota'), { code: 'EDQUOT' });
      return write(name, ...args);
    };
  ` : `require('node:fs').${failure === 'directory' ? 'mkdtempSync' : 'copyFileSync'} = () => {
    throw Object.assign(Error('staging failed'), { code: '${failure === 'unreadable' ? 'EIO' : failure === 'quota' ? 'EDQUOT' : 'ENOSPC'}' });
  };`);
  const args = portableArchiveArgs(volume, { purpose: 'keep', slug: 'kitchen', registrationOnly: false }, measure);
  const result = spawnSync(process.execPath, ['--require', shim, ...args], {
    cwd: dir, env: scriptEnv(dir, pathEntry(bin), { TMPDIR: dir }), encoding: 'utf8',
  });
  if (result.error) throw result.error;
  expect(result.status).toBe(1);
  expect(portableArchiveProblem(result.stderr)).toContain(failure === 'unreadable' ? 'pairing data could not be read' : `temporary disk (${dir}) is full`);
});
