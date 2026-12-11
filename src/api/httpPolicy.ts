import compress from '@fastify/compress';
import type { FastifyInstance } from 'fastify';

/** An import with a line of setup answers ahead of the file. */
export const IMPORT_WITH_VALUES = 'application/vnd.hatchabot.import';

export async function registerCompression(app: FastifyInstance): Promise<void> {
  // Compress what the app fetches: the page was 778 KB per load and the
  // /v1/agents poll 91 KB every 8 s, a quarter and an eighth of that gzipped —
  // it matters on a phone over the tailnet (review, 2026-09-29). Registered
  // first so every route below gets it. Text, JSON, JS, SVG and what mime-db
  // calls compressible — which includes octet-stream, so every download and
  // stream opts out by name (NO_COMPRESS): archives are already compressed and
  // files are streamed with a length the client checks. So does the console
  // proxy, which rewrites its page and passes the gateway's own encoding
  // through. Websocket upgrades never reach Fastify's reply at all. Request bodies are left alone (no decompression): an
  // upload is taken as sent. Brotli at quality 4, the plugin's default, since
  // 11 costs a second on the page.
  await app.register(compress, {
    threshold: 1024,
    encodings: ['br', 'gzip'],
    customTypes: /^text\/(?!event-stream)|(?:\+|\/)json(?:;|$)|^(?:application|text)\/javascript(?:;|$)|^image\/svg\+xml(?:;|$)/,
    globalDecompression: false,
  });
}

export function registerHttpPolicy(app: FastifyInstance): void {
  // Browser hardening on every response. No other site may frame the app (the
  // session cookie is SameSite=Strict, so a framed copy would be signed out
  // anyway — this makes it certain); nothing is content-sniffed; and a page
  // whose address carries a code (/join/…, a reset link) never sends that
  // address to another site as a Referer. Set only when a route hasn't: the
  // console proxy sets its own framing rule.
  app.addHook('onSend', async (_req, reply, payload) => {
    if (!reply.hasHeader('x-frame-options')) reply.header('x-frame-options', 'SAMEORIGIN');
    if (!reply.hasHeader('x-content-type-options')) reply.header('x-content-type-options', 'nosniff');
    if (!reply.hasHeader('referrer-policy')) reply.header('referrer-policy', 'same-origin');
    return payload;
  });

  // Agent archives and Files uploads arrive as raw bytes. How much of a body
  // is read is the route's to say (`takesAFile`, routeContext.ts), not the
  // parser's: with the limit here, every route held it in memory (HB-1688).
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer' },
    (_req, body, done) => done(null, body),
  );
  // An import with a template's setup answers (HB-0093): one line of JSON
  // (`{"values":{…}}`), a newline, then the .hatchabot file's bytes. Only the
  // import route takes it; the answers in the address passed Node's 16 KB limit.
  app.addContentTypeParser(
    IMPORT_WITH_VALUES,
    { parseAs: 'buffer' },
    (req, body, done) => {
      if (req.routeOptions?.url === '/v1/agents/import') return done(null, body);
      done(Object.assign(new Error(`Unsupported Media Type: ${IMPORT_WITH_VALUES}`), { statusCode: 415 }), undefined);
    },
  );
  // Any other body type reaches ONLY the console proxy, as bytes: the Control UI
  // sends attachments as multipart, which Fastify refused with 415 before the
  // proxy saw it (audit, 2026-10-23). Every other route keeps its 415.
  app.addContentTypeParser(
    '*',
    { parseAs: 'buffer' },
    (req, body, done) => {
      if ((req.routeOptions?.url ?? '').startsWith('/v1/agents/:id/console-ui/')) return done(null, body);
      done(Object.assign(new Error(`Unsupported Media Type: ${String(req.headers['content-type'] ?? '')}`), { statusCode: 415 }), undefined);
    },
  );
}
