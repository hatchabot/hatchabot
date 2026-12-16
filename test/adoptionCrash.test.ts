import { expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstAccountAdoption } from '../src/api/signIn/firstAccount.js';
import { scriptEnv } from './helpers/scriptEnv.js';
import { testWorld } from './helpers/testWorld.js';
import { seedRunningAgent } from './support/world.js';

it('killing a service during handover closes the held response and reopens the same pinned database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-drain-crash-')), path = join(dir, 'house.sqlite'), bin = join(dir, 'bin');
  mkdirSync(bin);
  const original = testWorld({ db: new Database(path), localOwner: 'dev-owner' });
  await seedRunningAgent({ ...original, owner: 'dev-owner' });
  original.db.close();
  const child = fork(new URL('./fixtures/adoptionCrash.ts', import.meta.url), [path], {
    cwd: dir, env: scriptEnv(dir, bin), execArgv: ['--import', import.meta.resolve('tsx')], silent: true,
  });
  let diagnostic = '';
  child.stderr?.on('data', chunk => { diagnostic += String(chunk); });
  const exit = once(child, 'exit');
  const message = () => Promise.race([once(child, 'message').then(([m]) => m),
    exit.then(() => { throw Error('service exited before reporting its state: ' + diagnostic); })]);
  try {
    const { port } = await message();
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/held' }, resolve).on('error', reject);
    });
    const chunks: Buffer[] = [];
    response.on('data', chunk => { chunks.push(chunk); });
    expect(String((await once(response, 'data'))[0])).toBe('before handover\n');
    // A partial HTTP 200 is never a successfully finished response.
    const closed = new Promise<void>(resolve => response.once('close', resolve));
    response.on('error', () => {});
    const pinned = message();
    child.send('adopt');
    expect(await pinned).toEqual({ draining: true });
    child.kill('SIGKILL');
    await exit; await closed;
    expect(response.complete).toBe(false);
    expect(Buffer.concat(chunks).toString()).toBe('before handover\n');
    const w = testWorld({ db: new Database(path) }), routes = await w.register();
    try {
      const adopt = firstAccountAdoption(w.store, { warn() {}, error() {} });
      expect(w.db.prepare('SELECT owner_id, done_at FROM first_account').get()).toEqual({ owner_id: 'user-garden', done_at: null });
      await adopt({ ownerId: 'user-other' });
      expect(w.store.getAgent('a1')?.ownerId).toBe('dev-owner');
      await adopt({ ownerId: 'user-garden' });
      expect(w.store.getAgent('a1')?.ownerId).toBe('user-garden');
      expect((await w.f.inject({ url: '/v1/agents/a1', headers: { 'x-hatchabot-owner': 'dev-owner' } })).statusCode).toBe(404);
    } finally { await routes.stop(); w.db.close(); }
  } finally { child.kill('SIGKILL'); await exit; rmSync(dir, { recursive: true, force: true }); }
}, 30_000);
