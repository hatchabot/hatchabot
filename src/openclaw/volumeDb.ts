/**
 * JS for the scripts that read one of OpenClaw's databases on an agent's
 * volume: `openDb(file)` gives it open to read, or throws why it cannot be.
 * No single quotes in it: one of the scripts sits inside `node -e '…'`.
 *
 * The volume of an agent that is not running is mounted read-only, and SQLite
 * reads a WAL database through -wal and -shm files it cannot make there
 * (READONLY or CANTOPEN): a plain read-only open worked only while the agent
 * ran (HB-0306 for the archive viewer, HB-2105 for the others). With no -wal
 * left (it stopped cleanly) the file alone is the whole database, and is read
 * as immutable. With one left (it was killed) its last messages are only in
 * that: where SQLite cannot use the two as they are, it reads a copy of them
 * in /tmp. The copy must fit there, and its names are gone as soon as it is
 * open, so no conversation stays behind however the script ends.
 * Any other error (busy, damaged) is thrown: never a reason to leave out a
 * -wal.
 */
export const OPEN_DB_JS = String.raw`const openDb = (file) => {
  const fs = require("fs"), path = require("path"), tmp = require("os").tmpdir(), { DatabaseSync } = require("node:sqlite");
  // Opening reads nothing yet: the first query is what fails.
  const open = (name, readOnly) => {
    const db = new DatabaseSync(name, { readOnly });
    try { db.exec("PRAGMA busy_timeout = 3000"); db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get(); return db; }
    catch (e) { try { db.close(); } catch {} throw e; }
  };
  try { return open(file, true); } catch (e) { if (![8, 14].includes(e.errcode & 255)) throw e; }
  const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
  const left = ["-wal", "-journal"].filter((s) => size(file + s));
  if (!left.length) return open(require("url").pathToFileURL(file).href + "?immutable=1", true);
  const need = ["", ...left].reduce((n, s) => n + size(file + s), 0), disk = fs.statfsSync(tmp);
  if (need * 1.1 > disk.bavail * disk.bsize) throw new Error("what was written last has to be read from a copy, and the disk there has no room for one (" + Math.ceil(need / 1e6) + " MB)");
  const dir = fs.mkdtempSync(path.join(tmp, "hatchabot-db-"));
  try {
    for (const s of ["", ...left]) fs.copyFileSync(file + s, path.join(dir, "db" + s));
    return open(path.join(dir, "db"), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};`;
