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
});
