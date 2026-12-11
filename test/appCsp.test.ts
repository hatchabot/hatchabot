import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createConsoleSessionEvents } from '../src/api/console/consoleSessionEvents.js';
import { createPublicAccessRecord, registerPublicAccess } from '../src/api/publicAccess.js';

let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

/** No sockets, probes, credentials or live installation: exercise the actual
 * response hook on main-listener requests while public access is not serving. */
function world(mode: 'accounts' | 'identity' | 'password') {
  app = Fastify();
  registerPublicAccess(app, { mode, record: createPublicAccessRecord(app.log, undefined).record, consoleEvents: createConsoleSessionEvents(), secret: Buffer.alloc(32, 7), throttle: { throttled: () => false, noteFailure() {} } });
  for (const path of ['/', '/join/fixture', '/signin', '/v1/agents/fixture/console-ui/', '/v1/agents/fixture/console-ui/assets/index.js']) {
    app.get(path, async (_req, reply) => reply.type('text/html').send('<html>fixture</html>'));
  }
  app.get('/custom', async (_req, reply) => reply.header('content-security-policy', "default-src 'none'").type('text/html').send('fixture'));
  app.get('/v1/agents/fixture/console-ui/custom', async (_req, reply) => reply.header('content-security-policy', "script-src 'sha256-fixture'").send('fixture'));
  return app;
}

describe('app script policy on the main listener (HB-1585)', () => {
  it.each(['accounts', 'identity', 'password'] as const)('protects app pages in %s mode without turning on public-only headers', async mode => {
    const f = world(mode);
    for (const path of ['/', '/join/fixture', '/signin', '/?next=fixture']) {
      const response = await f.inject({ url: path });
      expect(response.statusCode).toBe(200);
      const csp = String(response.headers['content-security-policy']);
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      // Google's origin as a source of its own, not as a piece of some other address (CodeQL js/incomplete-url-substring-sanitization).
      expect(new Set(csp.split(/[\s;]+/)).has('https://accounts.google.com')).toBe(mode === 'identity');
      for (const header of ['strict-transport-security', 'cross-origin-opener-policy', 'x-frame-options', 'x-robots-tag']) {
        expect(response.headers[header], header).toBeUndefined();
      }
    }
  });
  it('preserves an explicit page policy and leaves console pages and assets to their upstream policy', async () => {
    const f = world('accounts');
    expect((await f.inject('/custom')).headers['content-security-policy']).toBe("default-src 'none'");
    for (const path of ['/v1/agents/fixture/console-ui/', '/v1/agents/fixture/console-ui/assets/index.js']) {
      expect((await f.inject(path)).headers['content-security-policy']).toBeUndefined();
    }
    expect((await f.inject('/v1/agents/fixture/console-ui/custom')).headers['content-security-policy']).toBe("script-src 'sha256-fixture'");
  });
});
