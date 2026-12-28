/**
 * Asked by setup-host.sh and install-service.sh, which find no .env, before anybody is
 * led to a new key: does the database here hold credentials that only an earlier key
 * reads (src/orchestrator/backups/lostKey.ts, HB-2190)?
 *   tsx scripts/lost-key.ts [database] [backups folder]      the defaults when empty
 * A key at hand is given in HATCHABOT_SECRET_KEY, never as an argument. Exit 0, with
 * nothing said: no database, nothing stored in it, or that key reads it. Exit 3: what a
 * new key would lose, and how to put the old one back. Never a key, or any part of one.
 */
import { defaultBackupsDir, defaultDbPath } from '../src/envCompat.js';
import { lostKey, lostKeySteps, lostKeyWords } from '../src/orchestrator/backups/lostKey.js';

const [db, backups] = process.argv.slice(2);
const key = process.env.HATCHABOT_SECRET_KEY;
const lost = await lostKey(db || defaultDbPath(), backups || defaultBackupsDir(), key);
if (lost) {
  console.error(`✗ ${key && 'stored' in lost ? 'The key given is not the one' : 'There is no .env here'}: ${lostKeyWords(lost)}.\n  ${lostKeySteps(lost, 'no-file')}`);
  process.exit(3);
}
