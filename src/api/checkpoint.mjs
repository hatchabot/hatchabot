// A large WAL can take longer to write than SQLite's busy_timeout, which
// bounds lock contention alone. The shutdown owner can end this process.
import Database from 'better-sqlite3';

const [, , path, lockWaitMs] = process.argv;
const db = new Database(path, { fileMustExist: true, timeout: Number(lockWaitMs) });
try { db.pragma('wal_checkpoint(TRUNCATE)'); }
finally { db.close(); }
