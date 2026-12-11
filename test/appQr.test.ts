import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { testWorld } from './helpers/testWorld.js';

const webIndexPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'index.html');

describe('GET /app-qr.svg', () => {
  it('serves an SVG QR of the app URL (public, no auth needed for an <img>)', async () => {
    const { f, register } = testWorld();
    await register({
      webIndexPath,
      publicUrl: 'https://spark.example:8080',
    });
    const res = await f.inject({ method: 'GET', url: '/app-qr.svg' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/svg/);
    expect(res.body).toMatch(/<svg/);
  });
});

describe('browser hardening headers', () => {
  it('forbids framing by other sites, sniffing, and cross-site referrers on every response', async () => {
    const { f, register } = testWorld();
    await register({ webIndexPath });
    for (const url of ['/', '/healthz', '/v1/config', '/app-qr.svg', '/join/nope']) {
      const res = await f.inject({ method: 'GET', url });
      expect(res.headers['x-frame-options'], url).toBe('SAMEORIGIN');
      expect(res.headers['x-content-type-options'], url).toBe('nosniff');
      expect(res.headers['referrer-policy'], url).toBe('same-origin');
    }
  });
});
