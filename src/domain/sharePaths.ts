/**
 * Which folders of this machine may be handed to an agent, and where inside
 * it a folder may land: asked when a folder is shared, adopted or imported,
 * and again at every build (HB-1620: they were in lifecycle/provision.ts).
 */
import { homedir } from 'node:os';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { databasePath } from '../envCompat.js';

// Resolve the nearest existing parent too. A folder proposed before it is
// created may already be below a symlink to a protected location.
function canonical(path: string): string {
  try { return realpathSync(path); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || path === '/') throw err;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw err;
    return resolve(canonical(dirname(path)), basename(path));
  }
}

/** Where a protected place really is; by its name alone when that cannot be read. */
function realPlace(path: string): string {
  try { return canonical(path); } catch { return path; }
}

export function overlapsConsoleStorage(source: string, database: string, cacheDir: string): boolean {
  const overlaps = (a: string, b: string) => a === '/' || b === '/' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
  const real = canonical(source);
  const directories = [dirname(database), dirname(canonical(database)), cacheDir];
  return directories.some(path => overlaps(source, path) || overlaps(real, canonical(path)));
}

/**
 * Paths that must never be handed to an agent: they would give it the keys to
 * the whole installation rather than access to your data.
 */
export function sharePathProblem(p: string, opts: { home?: string } = {}): string | undefined {
  const home = opts.home ?? homedir();
  if (!p.startsWith('/')) return 'Use an absolute path.';
  let norm = resolve(p).replace(/\/+$/, '') || '/';
  if (norm === '/') return 'Sharing the whole filesystem is not allowed.';
  // Docker splits -v on ':' — a colon in the path broke every later rebuild
  // after the old container was already gone (night review, 2026-09-28).
  if (norm.includes(':')) return `Refusing ${norm}: a folder name with ":" cannot be shared (Docker reads it as a separator). Rename the folder first.`;
  // Judge the real location: a symlink inside an already-shared folder must
  // not become a door to ~/.ssh. Non-existent paths are judged lexically.
  try {
    if (lstatSync(norm).isSymbolicLink()) return `Refusing ${norm}: it is a symlink — share the real folder instead.`;
    norm = realpathSync(norm);
  } catch { /* not there yet — lexical check below */ }
  if (norm === home || norm === realPlace(home)) return 'Sharing your whole home folder is not allowed — pick a folder inside it.';
  try {
    const database = databasePath();
    if (overlapsConsoleStorage(resolve(p), database, resolve(dirname(database), 'console-images'))) {
      return `Refusing ${norm}: the Hatchabot database or console files.`;
    }
  } catch { return `Refusing ${norm}: the folder's real location could not be checked.`; }
  // A backup folder of the owner's choosing (a NAS, say) holds the database and
  // the key that opens every credential in it, as the default one does: the
  // folder named and where it really is (review, 2026-10-22).
  const backupDirs: Array<readonly [string, string]> = [];
  const custom = process.env.HATCHABOT_BACKUP_DIR?.trim();
  if (custom && custom.startsWith('/')) {
    const named = resolve(custom).replace(/\/+$/, '') || '/';
    backupDirs.push([named, 'every backup, including other agents']);
    try { const real = realpathSync(named); if (real !== named) backupDirs.push([real, 'every backup, including other agents']); } catch { /* not made yet */ }
  }
  const forbidden = [
    ...backupDirs,
    [resolve(home, '.claude'), 'that holds your Claude credentials'],
    [resolve(home, '.ssh'), 'that holds your SSH keys'],
    [resolve(home, '.config/hatchabot'), 'that holds Hatchabot access tokens'],
    [resolve(home, '.config/agentclaw'), 'that holds Hatchabot access tokens'],
    ['/etc', 'system configuration'],
    ['/root', "the root user's home"],
    ['/var/lib/docker', 'every agent volume, including other agents'],
    ['/proc', 'kernel state'],
    ['/sys', 'kernel state'],
    ['/var/run/docker.sock', 'the Docker socket — root on this machine'],
    ['/run/docker.sock', 'the Docker socket — root on this machine'],
    [resolve(home, 'hatchabot-prod'), 'the Hatchabot installation (.env holds the secret key)'],
    [resolve(home, 'agentclaw-prod'), 'the Hatchabot installation (.env holds the secret key)'],
    [resolve(home, 'hatchabot-backups'), 'every backup, including other agents'],
    [resolve(home, 'agentclaw-backups'), 'every backup, including other agents'],
    [resolve(home, '.docker'), 'Docker credentials'],
    [resolve(home, '.aws'), 'cloud credentials'],
    [resolve(home, '.gnupg'), 'your GPG keys'],
    [resolve(home, '.kube'), 'cluster credentials'],
    [resolve(home, '.config'), 'application credentials (share a folder inside it, not the whole thing)'],
  ] as const;
  for (const [named, why] of forbidden) {
    // By its real place too, as the folder itself is judged: with /home a link
    // to a bigger disk no rule of the home folder's matched, and ~/.ssh could
    // be shared (HB-2224).
    for (const bad of [named, realPlace(named)]) {
      // Inside a forbidden path, or an ANCESTOR of one (sharing /var hands over docker.sock).
      if (norm === bad || norm.startsWith(`${bad}/`) || bad.startsWith(`${norm}/`)) return `Refusing ${norm}: ${why}.`;
    }
  }
  return undefined;
}

/**
 * A folder mounted at its host path lands there inside the container too: never
 * on or over the agent's own home or the image's system paths, nor in place of
 * its scratch folders (a folder inside /tmp is fine; /tmp itself is not) (HB-0053).
 */
export function hostPathTargetProblem(p: string): string | undefined {
  const norm = resolve(p).replace(/\/+$/, '') || '/';
  const within = ['/home/node', '/opt', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/dev', '/proc', '/sys'];
  const itself = ['/tmp', '/var', '/run'];
  for (const bad of [...within, ...itself]) {
    const inside = within.includes(bad) && norm.startsWith(`${bad}/`);
    if (norm === '/' || norm === bad || inside || bad.startsWith(`${norm}/`)) {
      return `Refusing ${norm}: inside the agent it would cover ${bad}, which the agent itself runs from. Share it at /data instead.`;
    }
  }
  return undefined;
}
