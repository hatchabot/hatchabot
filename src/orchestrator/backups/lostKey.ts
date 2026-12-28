import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import Database from 'better-sqlite3';
import { envSettings } from '../../config/envCatalog.js';
import { shellQuote } from '../../openclaw/configWriter.js';
import { LocalSecretStore } from '../../secrets/localSecretStore.js';

/**
 * A database whose stored credentials the key at hand does not read (HB-2190).
 *
 * The key in .env is the only thing that reads the bot tokens, AI keys and
 * sign-ins in the database. With .env or that line gone, the doctor, the
 * service's start and the setup scripts each told people to make a new one:
 * done to the letter, it lost all of them for good, while last night's backup
 * set held the right key. They ask here first, and say what this says.
 *
 * Never a key, nor any part of one, in what it returns or throws: only which
 * file has it.
 */
export type LostKey = {
  /** The database asked about, and the backups folder looked in, absolute. */
  db: string; backups: string;
} & (
  /** How many credentials it stores, and the newest backup set whose saved key reads them (`file`: its secret-key.env). */
  | { stored: number; set?: { date: string; file: string } }
  /** It could not be looked into (locked, damaged, not this user's): cannot tell, never "nothing stored". */
  | { unread: string }
);

const SET = /^\d{4}-\d{2}-\d{2}$/;

/**
 * What a new key would lose, or undefined when nothing would be: no database,
 * one with no stored credentials, or one `key` reads. Any row it reads will do,
 * as the backup's own check has it (HB-1228): one left from an older key
 * beside today's is not this. Among the sets, the key that reads the most, the
 * newest on a tie: another install's sets in the same folder read none.
 */
export async function lostKey(db: string, backups: string, key?: string): Promise<LostKey | undefined> {
  if (!existsSync(db)) return undefined;
  const at = { db: resolve(db), backups: resolve(backups) };
  let handle: Database.Database | undefined;
  try {
    handle = new Database(db, { readonly: true, fileMustExist: true });
    if (!handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'secrets'").get()) return undefined;
    const refs = (handle.prepare('SELECT ref FROM secrets').all() as Array<{ ref: string }>).map((r) => r.ref);
    if (!refs.length) return undefined;
    const open = handle;
    const readBy = async (value: string, enough = refs.length): Promise<number> => {
      const store = new LocalSecretStore(open, LocalSecretStore.keyFromEnv({ HATCHABOT_SECRET_KEY: value }));
      let n = 0;
      for (const ref of refs) if (await store.get(ref).then(() => true, () => false) && ++n >= enough) break;
      return n;
    };
    if (key && await readBy(key, 1)) return undefined;
    let best: { date: string; file: string; reads: number } | undefined;
    const tried = new Set<string>();
    for (const { date, file, value } of savedKeys(backups)) {
      if (tried.has(value)) continue;
      tried.add(value);
      const reads = await readBy(value);
      if (reads > (best?.reads ?? 0)) best = { date, file, reads };
    }
    return { ...at, stored: refs.length, ...(best ? { set: { date: best.date, file: best.file } } : {}) };
  } catch (err) {
    return { ...at, unread: String((err as Error)?.message ?? err).slice(0, 160) };
  } finally { handle?.close(); }
}

/** The key each set saved, newest set first; one that cannot be read, or has none, is passed over. */
function* savedKeys(backups: string): Generator<{ date: string; file: string; value: string }> {
  let dates: string[] = [];
  try { dates = readdirSync(backups).filter((d) => SET.test(d)).sort().reverse(); } catch { /* no backups folder */ }
  for (const date of dates) {
    const file = join(resolve(backups), date, 'secret-key.env');
    let value: string | undefined;
    try { const saved = parseEnv(readFileSync(file, 'utf8')); value = envSettings.secretKey.read(saved) ?? saved.AGENTCLAW_SECRET_KEY; } catch { /* not in this set, or not this user's */ }
    if (value) yield { date, file, value };
  }
}

const LOSS = 'every bot token, AI key and sign-in has to be entered again';

/** What is at stake, for a person: the doctor's lines, the start's error and the setup scripts say the same. */
export function lostKeyWords(lost: LostKey): string {
  return 'unread' in lost
    ? `the database ${lost.db} could not be read (${lost.unread}), so it cannot be told whether it holds stored credentials`
    : `the database ${lost.db} holds stored credentials (${lost.stored}: bot tokens, AI keys, sign-ins), which only the key they were stored with reads`;
}

/** Where the key is missing from: no .env at all, a .env without its line, or a .env with another key. */
export type KeyMissing = 'no-file' | 'no-line' | 'other-key';

/**
 * The way on. The command comes last, on a line of its own, to be copied whole; it works
 * from any folder: typed in another, `>> .env` would leave the key in a file there.
 */
export function lostKeySteps(lost: LostKey, missing: KeyMissing): string {
  // The install's folder: the doctor, the service and the setup scripts each run in it.
  const run = (command: string) => `\n      cd ${shellQuote(process.cwd())} && ${command}`;
  if ('set' in lost && lost.set) {
    const file = shellQuote(lost.set.file);
    const back = `Put that key back, from the backup set of ${lost.set.date}. Do not make a new one: it reads none of them, and ${LOSS}.`;
    // On a line of its own: a last line with no end would take the key onto it. The last line of a name wins.
    return missing === 'no-file'
      ? `${back} This writes .env with that key; other settings you had there, such as PORT or HATCHABOT_PUBLIC_URL, are yours to add again:${run(`HATCHABOT_SETUP_ENV="$(cat ${file})" ./scripts/setup-host.sh`)}`
      : `${back} Run:${run(`{ echo; cat ${file}; } >> .env && ./scripts/restart.sh`)}`;
  }
  const fresh = `${LOSS}. To go on with one all the same:${run(missing === 'no-file' ? 'HATCHABOT_SETUP_NEW_KEY=1 ./scripts/setup-host.sh'
    // od, not node: a bundle install's own Node is on no PATH.
    : `printf '\\nHATCHABOT_SECRET_KEY=%s\\n' "$(od -An -tx1 -N32 /dev/urandom | tr -d ' \\n')" >> .env && ./scripts/restart.sh`)}`;
  if ('unread' in lost) return `See why first (another program holding it, a copy not finished, another user's file), then look again. With a new key any there are lost: ${fresh}`;
  const none = `No backup set in ${lost.backups} has that key. Look for an older .env, or another backups folder,`;
  // There is a new key already: what is left to do is what it costs.
  if (missing === 'other-key') return `${none} and put its HATCHABOT_SECRET_KEY line in place of the one there. If that key is gone for good, so are they: ${LOSS}, with the key that is there now`;
  // A .env of that one line would have no sign-in: setup writes the rest.
  return missing === 'no-file'
    ? `${none} and give setup the one that has it:${run('HATCHABOT_SETUP_ENV="$(cat <that file>)" ./scripts/setup-host.sh')}\n    With a new key they are lost: ${fresh}`
    : `${none} and put its HATCHABOT_SECRET_KEY line back. With a new key they are lost: ${fresh}`;
}

/** The service's start with no key, on a database that needs the one it had: its message alone is what the log shows. */
export class LostKeyError extends Error {
  constructor(lost: LostKey, envFile: boolean) {
    super(`Hatchabot did not start: ${envFile ? 'HATCHABOT_SECRET_KEY is not set in .env' : '.env is missing'}, and ${lostKeyWords(lost)}.\n${lostKeySteps(lost, envFile ? 'no-line' : 'no-file')}`);
    this.name = 'LostKeyError';
  }
}
