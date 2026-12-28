import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { ProviderError } from '../src/providers/provider.js';
import { installErrorHandler } from '../src/api/errorHandler.js';

/** What the app's error handler answers when a route throws (src/api/errorHandler.ts). */

describe('internal error text never reaches the client', () => {
  it('a ProviderError answers with its user message; anything else with a fixed line', async () => {
    const f = Fastify();
    installErrorHandler(f);
    f.get('/docker', async () => { throw new ProviderError('docker stop failed: ssh: connect to host laptop.tailnet-example.ts.net port 22', "Couldn't reach that host's Docker daemon."); });
    f.get('/boom', async () => { throw new Error('/var/lib/docker/volumes/hatchabot-secret-vol is full'); });
    const a = await f.inject({ method: 'GET', url: '/docker' });
    expect(a.statusCode).toBe(500);
    expect(a.json()).toEqual({ error: "Couldn't reach that host's Docker daemon." });
    expect(a.body).not.toContain('ssh');
    const b = await f.inject({ method: 'GET', url: '/boom' });
    expect(b.json().error).toMatch(/Something went wrong/);
    expect(b.body).not.toContain('/var/lib');
  });

  it('a full disk of this machine is named, from SQLite or a file; a runner\'s, in Docker\'s words, is not taken for it (HB-2167)', async () => {
    const f = Fastify();
    installErrorHandler(f);
    const thrown: Record<string, Error> = {
      sqlite: Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }),
      file: Object.assign(new Error("ENOSPC: no space left on device, write '/srv/hatchabot/data/x'"), { code: 'ENOSPC' }),
      quota: Object.assign(new Error('EDQUOT: disk quota exceeded, write'), { code: 'EDQUOT' }),
      runner: new Error('docker cp failed: no space left on device'),
    };
    f.get<{ Params: { which: string } }>('/:which', async (req) => { throw thrown[req.params.which]; });
    for (const which of ['sqlite', 'file', 'quota']) {
      const r = await f.inject({ url: `/${which}` });
      expect([r.statusCode, r.json()], which).toEqual([507, { error: "This machine's disk is full, so this could not be saved. Free some space, then try again." }]);
    }
    const runner = await f.inject({ url: '/runner' });
    expect([runner.statusCode, runner.json().error]).toEqual([500, expect.stringMatching(/Something went wrong/)]);
  });
});
