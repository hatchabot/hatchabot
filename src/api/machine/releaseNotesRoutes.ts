import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { PageDeps } from './pageRoutes.js';

interface ReleaseNotes {
  version: string;
  date: string;
  sections: Array<{ heading: string; body: string }>;
}

/** The install's CHANGELOG is newest first. Ignore its introduction and archive index. */
function recentReleases(changelog: string): ReleaseNotes[] {
  const releases: ReleaseNotes[] = [];
  for (const block of changelog.split(/^## /m).slice(1)) {
    const release = /^\[(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\] — (\d{4}-\d{2}-\d{2})[ \t]*(?:\n|$)/.exec(block);
    if (!release) continue;
    const [intro, ...groups] = block.slice(release[0].length).split(/^### /m);
    const sections = groups.map(group => {
      const [heading, ...lines] = group.split('\n');
      return { heading: heading!.trim(), body: lines.join('\n').trim() };
    });
    if (intro?.trim()) sections.unshift({ heading: '', body: intro.trim() });
    const upgrade = sections.findIndex(s => s.heading === 'Upgrading');
    if (upgrade > 0) sections.unshift(...sections.splice(upgrade, 1));
    releases.push({ version: release[1]!, date: release[2]!, sections });
    if (releases.length === 3) break;
  }
  return releases;
}

export function registerReleaseNotesRoutes(app: FastifyInstance, { version, webIndexPath }: PageDeps): void {
  const changelog = webIndexPath ? resolve(dirname(webIndexPath), '../CHANGELOG.md') : new URL('../../../CHANGELOG.md', import.meta.url);
  app.get('/v1/release-notes', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    try {
      return { version, releases: recentReleases((await readFile(changelog, 'utf8')).replace(/\r\n/g, '\n')) };
    } catch {
      return reply.code(503).send({ error: 'The installed CHANGELOG.md could not be read.' });
    }
  });
}
