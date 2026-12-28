import type { FastifyInstance } from 'fastify';

const DISK_FULL = "This machine's disk is full, so this could not be saved. Free some space, then try again.";
/** The disk with the database (or another file of Hatchabot's) has no room left: SQLite's answer to a write, or the file system's. */
const ownDiskFull = (e: Error & { code?: unknown }): boolean => e.code === 'SQLITE_FULL' || e.code === 'ENOSPC' || e.code === 'EDQUOT';

/**
 * Fastify's default handler sends err.message to the client. A rethrown
 * ProviderError's message holds docker's stderr — container names, runner
 * endpoints, daemon paths (26th audit). Only the user-facing text goes out;
 * the detail goes to the log. Client errors (validation, 4xx) keep their text.
 */
export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, req, reply) => {
    const e = err as Error & { statusCode?: number; userMessage?: string };
    if (e.userMessage) {
      req.log.warn({ err }, 'provider error');
      // 503: worth trying again (TelegramUnavailableError).
      const code = e.statusCode && ((e.statusCode >= 400 && e.statusCode < 500) || e.statusCode === 503) ? e.statusCode : 500;
      return reply.code(code).send({ error: e.userMessage });
    }
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.code(e.statusCode).send({ error: e.message });
    }
    if (ownDiskFull(e)) {
      req.log.error({ err }, 'disk full: a write was refused');
      return reply.code(507).send({ error: DISK_FULL });
    }
    req.log.error({ err }, 'unhandled route error');
    return reply.code(500).send({ error: 'Something went wrong on the server — its log has the details.' });
  });
}
