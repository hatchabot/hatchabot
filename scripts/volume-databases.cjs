// The SQLite databases in an agent's volume, for the nightly backup and for the
// restore drill (HB-2134). An agent keeps its conversations in one.
// tar reads that for seconds while the agent goes on writing, and when SQLite
// folds its write-ahead log into the file meanwhile, the copy is part old and
// part new: a damaged database, in an archive that reads whole. So the archive
// gets SQLite's own snapshot of each, under the file's own name, with no -wal
// or -shm beside it: they belong to the live file.
//
// Run as text by the runtime image's Node (a runner has no file of ours) in a
// throwaway container, the volume read-only:
//   node --no-warnings -e "$text" archive <file, or - for stdout> <tar's options> -C <volume> .
//     The archive those arguments make with `tar cz`, and tar's exit code. With
//     no database in the volume it is that archive, byte for byte. One that
//     cannot be snapshotted (another program holds it locked, too little room)
//     is copied as it is, then read back from the archive and checked.
//   node --no-warnings -e "$text" check <folder>
//     The databases in a folder nothing uses (a restored copy): exits 0.
// What it finds is a line each on stderr, for the script: "@db <what> <file>: <why>".
//   live     copied as it is: whole, or not known
//   damaged  its copy is damaged
//   own      its copy is damaged, and so is the agent's own file
// and "@db done" last, without which an archive is not to be kept: Node's own
// exit code for a program that broke off is 1, tar's for a file that changed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const SIDECARS = ['-wal', '-shm', '-journal'];
/** Snapshots and checks may take this long in all; what is left then is copied as it is. */
const LIMIT_MS = 10 * 60_000;
/** A database with no write-ahead log cannot be written while it is read: a larger one is not held up. */
const HELD_MAX = 64 * 2 ** 20;
const SPARE = 256 * 2 ** 20;

/** A name an agent chose, as one line of plain text. */
const plain = text => String(text).replace(/[^\x20-\x7e]/g, '?').slice(0, 300);
const say = (what, name, why) => fs.writeSync(2, `@db ${what} ./${plain(name)}: ${plain(why)}\n`);

function isDatabase(file) {
  let fd;
  try {
    // Not a link, and not held up by a pipe put in its place.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const head = Buffer.alloc(16);
    return fs.readSync(fd, head, 0, 16, 0) === 16 && head.toString('latin1') === 'SQLite format 3\0';
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Every database under `root` by what it is, whatever its name, and what all files there take. */
function look(root, skipped = new Set()) {
  const found = [];
  let bytes = 0;
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const name = dir + e.name, file = path.join(root, name);
      if (skipped.has('./' + name)) continue;
      if (e.isDirectory()) { walk(name + '/'); continue; }
      const st = e.isFile() && fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st) continue;
      bytes += st.size;
      if (st.size && st.size % 512 === 0 && isDatabase(file)) found.push({ name, st });
    }
  };
  walk('');
  return { found, bytes };
}

/** SQLite's snapshot of `from`, a file inside the volume, as `to`. */
async function snapshot(from, to, size) {
  const { DatabaseSync, backup } = require('node:sqlite');
  if (typeof backup !== 'function') throw Error('this image has no SQLite that can');
  // An agent may put a link in the file's place meanwhile, to a file outside its volume.
  const inside = at => { if (at !== from) throw Error('it was replaced'); };
  inside(fs.realpathSync(from));
  const db = new DatabaseSync(from, { readOnly: true });
  try {
    // One read transaction to the end: another program's writes neither show in the copy nor start it over.
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF; BEGIN');
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
    inside(db.location());
    if (size > HELD_MAX && db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') throw Error('too large to hold its writer up');
    await backup(db, to, { rate: 2048 });
    return;
  } catch (err) {
    // Closed, with a write-ahead log to make first, on a read-only mount (SQLITE_READONLY, SQLITE_CANTOPEN).
    if (![8, 14].includes(err.errcode & 255)) throw err;
  } finally { db.close(); }

  // With no log beside it the file is the whole database: copied, it must be the same file, unchanged, after.
  const fd = fs.openSync(from, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const as = () => {
      for (const s of ['-wal', '-journal']) if (fs.lstatSync(from + s, { throwIfNoEntry: false })?.size) throw Error('it is in use');
      inside(fs.realpathSync(from));
      return [fs.fstatSync(fd, { bigint: true }), fs.lstatSync(from, { bigint: true })]
        .map(st => [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join()).join();
    };
    const before = as(), out = fs.openSync(to, 'w', 0o600), part = Buffer.alloc(2 ** 20);
    try { for (let n; (n = fs.readSync(fd, part, 0, part.length, null)) > 0;) fs.writeSync(out, part, 0, n); } finally { fs.closeSync(out); }
    if (as() !== before) throw Error('it is in use');
  } finally { fs.closeSync(fd); }
}

/** quick_check's first finding, or nothing for a whole one. One that cannot be asked throws. */
function damage(file, readOnly) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF');
    const said = Object.values(db.prepare('PRAGMA quick_check(1)').get())[0];
    return said === 'ok' ? undefined : said;
  } catch (err) {
    if ([11, 26].includes(err.errcode & 255)) return err.message; // SQLITE_CORRUPT, SQLITE_NOTADB
    throw err;
  } finally { db.close(); }
}

/**
 * The work on each database, in a process of its own: one that hangs or
 * brings SQLite down ends there, and those it did not come to have no answer.
 */
function each(work, jobs, until) {
  const answers = new Map();
  if (!jobs.length) return answers;
  const run = spawnSync(process.execPath, [...process.execArgv, work], {
    input: JSON.stringify(jobs), encoding: 'utf8', maxBuffer: 2 ** 28, timeout: Math.max(1000, until - Date.now()), killSignal: 'SIGKILL',
  });
  for (const line of (run.stdout ?? '').split('\n').slice(0, -1)) { const [name, why] = JSON.parse(line); answers.set(name, why); }
  return answers;
}
async function worker(work) {
  for (const { name, from, to, size, readOnly } of JSON.parse(fs.readFileSync(0, 'utf8'))) {
    let why = null;
    try { why = (work === 'snapshots' ? await snapshot(from, to, size) : damage(from, readOnly)) ?? null; } catch (err) { why = { failed: err.message }; }
    fs.writeSync(1, JSON.stringify([name, why]) + '\n');
  }
}

/** What each check found: `damaged` or, for one that could not be asked, nothing. */
const checked = (jobs, until) => new Map([...each('checks', jobs, until)].filter(([, why]) => typeof why === 'string'));

async function archive(target, args) {
  const at = args.lastIndexOf('-C');
  const root = fs.realpathSync(args[at + 1]), options = args.slice(0, at);
  const until = Date.now() + LIMIT_MS;
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'databases-'));
  try {
    const { found, bytes } = look(root, new Set(options.map(o => o.replace(/^--exclude=/, ''))));
    const at = (dir, name) => { const file = path.join(stage, dir, name); fs.mkdirSync(path.dirname(file), { recursive: true }); return file; };
    // Room for the copies must leave room for the archive, at most what the volume holds.
    const { bavail, bsize } = fs.statfsSync(stage);
    let room = bavail * bsize - bytes - SPARE;
    const live = new Map(), whole = [];
    const jobs = [];
    for (const { name, st } of found.sort((a, b) => a.st.size - b.st.size)) {
      const size = st.size + (fs.lstatSync(path.join(root, name + '-wal'), { throwIfNoEntry: false })?.size ?? 0);
      // tar's list of names to leave out has one a line, and drops the spaces after it.
      if (/\n|\s$/.test(name)) live.set(name, 'its name cannot be listed');
      else if (size > room) live.set(name, 'too little room for a copy');
      else { room -= size; jobs.push({ name, st, size, from: path.join(root, name), to: at('files', name) }); }
    }
    const answers = each('snapshots', jobs, until);
    for (const { name, st, to } of jobs) {
      let why = answers.has(name) ? answers.get(name)?.failed : 'it took too long';
      if (!why) {
        try {
          fs.chownSync(to, st.uid, st.gid); fs.chmodSync(to, st.mode & 0o7777); fs.utimesSync(to, st.atime, st.mtime);
          whole.push(name);
          continue;
        } catch (err) { why = err.message; }
      }
      fs.rmSync(to, { force: true });
      live.set(name, why);
    }

    const list = (name, lines, end) => { const file = path.join(stage, name); fs.writeFileSync(file, lines.map(l => l + end).join('')); return file; };
    const full = ['cz', ...options];
    if (whole.length) full.push('--no-wildcards', '-X', list('leave-out', whole.flatMap(n => ['', ...SIDECARS].map(s => `./${n}${s}`)), '\n'));
    full.push('-C', root, '.');
    // Named without the ./, which the names left out have.
    if (whole.length) full.push('-C', path.join(stage, 'files'), '--null', '-T', list('whole', whole, '\0'));

    const out = target === '-' ? 1 : fs.openSync(target, 'w', 0o600);
    const ended = child => new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => resolve(code ?? 2)); });
    const toCheck = [...live.keys()].filter(name => {
      const size = found.find(f => f.name === name).st.size;
      return size <= room && (room -= size, true);
    });
    const tar = spawn('tar', full, { stdio: ['ignore', toCheck.length ? 'pipe' : out, 'inherit'] });
    const code = ended(tar);
    let unpacked;
    if (toCheck.length) {
      fs.mkdirSync(path.join(stage, 'copied'));
      const names = list('live', toCheck.flatMap(n => ['', ...SIDECARS].map(s => `./${n}${s}`)), '\0');
      const back = spawn('tar', ['xz', '--no-same-owner', '-C', path.join(stage, 'copied'), '--null', '-T', names], { stdio: ['pipe', 'ignore', 'ignore'] });
      back.stdin.on('error', () => {});
      unpacked = ended(back).catch(() => {});
      const file = fs.createWriteStream('', { fd: out, autoClose: false });
      const written = new Promise((resolve, reject) => { file.once('error', reject); file.once('finish', resolve); });
      tar.stdout.pipe(back.stdin);
      tar.stdout.pipe(file);
      await written;
    }
    const rc = await code;
    if (rc > 1) return rc;
    await unpacked;

    const copied = toCheck.map(name => ({ name, from: path.join(stage, 'copied', name) })).filter(({ from }) =>
      ['', ...SIDECARS].every(s => { const st = fs.lstatSync(from + s, { throwIfNoEntry: false }); return st ? st.isFile() : s; }));
    const bad = checked(copied, until);
    // One the agent itself has damaged is no fault of the copy.
    const own = checked([...bad.keys()].map(name => ({ name, from: path.join(root, name), readOnly: true })), until);
    for (const [name, why] of live) say(own.has(name) ? 'own' : bad.has(name) ? 'damaged' : 'live', name, bad.get(name) ?? why);
    fs.writeSync(2, '@db done\n');
    return rc;
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

function check(folder) {
  const root = fs.realpathSync(folder);
  // Half the time: the drill's own limit holds the unpacking too.
  const bad = checked(look(root).found.map(({ name }) => ({ name, from: path.join(root, name) })), Date.now() + LIMIT_MS / 2);
  for (const [name, why] of bad) say('damaged', name, why);
}

(async () => {
  const [work, ...args] = process.argv.slice(1);
  if (work === 'archive') process.exitCode = await archive(args[0], args.slice(1));
  else if (work === 'check') check(args[0]);
  else await worker(work);
})().catch(err => { fs.writeSync(2, plain(err.message) + '\n'); process.exitCode = 3; });
