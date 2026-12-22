// The transfer runs on the Linux install's machine. Locate the answering
// service and its open SQLite database, so a second install or a remote URL cannot
// accidentally supply a disk reading for the wrong staging directory.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readlinkSync, statfsSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { BASE, api, hbt } from './live-lib.mjs';

const command = (bin, args) => execFileSync(bin, args, { encoding: 'utf8', timeout: 15_000 }).trim();
const free = path => {
  const fs = statfsSync(path, { bigint: true });
  return Number(fs.bavail * fs.bsize);
};

function stagingSpace(facts) {
  const url = new URL(BASE);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Run transfer at the local control-plane listener to measure its staging disk.');
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const listeners = command('ss', ['-Hlntp', 'sport', '=', ':' + port]).split('\n');
  const pid = command('systemctl', ['--user', 'show', 'hatchabot.service', '-p', 'MainPID', '--value']);
  if (!/^[1-9]\d*$/.test(pid) || !listeners.every(line => line.includes('pid=' + pid + ','))) throw new Error('Cannot identify the serving process for the staging disk check.');
  const fd = '/proc/' + pid + '/fd';
  if (!facts.db?.present || !facts.db.path) throw new Error('Doctor could not identify the configured database.');
  const db = resolve(readlinkSync('/proc/' + pid + '/cwd'), facts.db.path);
  const configured = statSync(join('/proc', pid, 'root', db));
  const opened = readdirSync(fd).some(entry => {
    try {
      const file = statSync(join(fd, entry));
      return file.dev === configured.dev && file.ino === configured.ino;
    } catch (err) { if (err.code !== 'ENOENT') throw err; return false; }
  });
  if (!opened) throw new Error('Doctor describes a different database from the listener.');
  const suffix = createHash('sha256').update(basename(db)).digest('hex').slice(0, 16);
  const parent = join('/proc', pid, 'root', dirname(db));
  try { return free(join(parent, 'move-copies-' + suffix)); }
  catch (err) { if (err.code !== 'ENOENT') throw err; return free(parent); }
}

async function volumeSpace(facts, source) {
  // An existing mount of an ordinary local named volume measures the Docker
  // daemon's volume store, including when Docker runs inside its own VM.
  const context = facts.dockerContext;
  const daemonId = context?.pinned && !context.unchecked && command('docker', ['--context', context.pinned, 'info', '--format', '{{.ID}}']);
  if (!daemonId || daemonId !== command('docker', ['info', '--format', '{{.ID}}'])) {
    throw new Error('Select the Docker daemon pinned by the running service before checking its volume space.');
  }
  const root = command('docker', ['info', '--format', '{{.DockerRootDir}}']);
  // Only this run's own agent is measured from inside; never the household's.
  if (!source) return probeSpace(facts, root);
  const hosts = await api('/v1/hosts');
  const agents = { status: 200, json: [source] };
  if (hosts.status !== 200) throw new Error('Cannot identify a local Docker volume.');
  const host = hosts.json.find(h => h.kind === 'local');
  const ids = agents.json.filter(a => host && a.hostId === host.id && a.state === 'RUNNING' && a.runtimeRef)
    .map(a => a.runtimeRef.replace(/^docker:\/\//, ''));
  for (const id of ids) {
    const mounts = JSON.parse(command('docker', ['inspect', '--format', '{{json .Mounts}}', id]));
    for (const m of mounts.filter(m => m.Type === 'volume' && m.Driver === 'local' && m.Destination === '/home/node')) {
      const [volume] = JSON.parse(command('docker', ['volume', 'inspect', m.Name]));
      if (Object.keys(volume.Options ?? {}).length || volume.Mountpoint !== join(root, 'volumes', m.Name, '_data')) continue;
      try {
        const disks = [m.Destination, '/'].map(path => {
          const df = command('docker', ['exec', id, '/bin/df', '-Pk', path]);
          const kib = Number(df.split('\n').at(-1).trim().split(/\s+/)[3]);
          return kib * 1024;
        });
        if (disks.every(n => Number.isSafeInteger(n) && n >= 0)) return Math.min(...disks);
      } catch { /* try the next mounted local volume */ }
    }
  }
  throw new Error('Cannot measure the Docker volume filesystem. A running container with a standard local volume and df is required.');
}

/**
 * Before this run has an agent, or after it removed it: a throwaway volume and
 * container on the install's runtime image (no network, no capabilities)
 * measure the daemon's volume store and its writable layer.
 */
function probeSpace(facts, root) {
  const image = facts.runtimeImage && facts.runtimeImageName;
  if (!image) throw new Error('Doctor names no runtime image to measure the Docker volume store with.');
  const name = 'hb-live-space-' + randomBytes(6).toString('hex');
  command('docker', ['volume', 'create', name]);
  try {
    const [volume] = JSON.parse(command('docker', ['volume', 'inspect', name]));
    if (Object.keys(volume.Options ?? {}).length || volume.Mountpoint !== join(root, 'volumes', name, '_data')) {
      throw new Error('Cannot measure the Docker volume filesystem: the volume store is not an ordinary local one.');
    }
    const out = command('docker', ['run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--entrypoint', '/bin/df',
      '-v', name + ':/home/node', image, '-Pk', '/home/node', '/']);
    const disks = out.split('\n').slice(1).filter(Boolean).map(line => Number(line.trim().split(/\s+/)[3]) * 1024);
    if (disks.length !== 2 || !disks.every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Cannot read the Docker volume filesystem.');
    return Math.min(...disks);
  } finally {
    try { command('docker', ['volume', 'rm', '-f', name]); }
    catch { console.error(`Could not remove the space probe volume ${name}: docker volume rm ${name}`); }
  }
}

async function measureSpace(folder, source) {
  const facts = JSON.parse(hbt(['doctor', '--json']).stdout).facts;
  return [await volumeSpace(facts, source), stagingSpace(facts), free(folder)];
}

export async function checkTransferSpace(folder, mib, copies = 4, source, measure = measureSpace) {
  // Count the downloaded file, server stage, Docker importer scratch archive
  // and expanded volume as if all four shared a filesystem. Reserve 1 GiB for normal agent
  // contents, archive overhead and other work. Never clamp below the test.
  const available = await measure(folder, source);
  if (available.length !== 3 || !available.every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Incomplete transfer disk measurements');
  // The framed header is bounded at 4 MiB. Budget gzip overhead too, so it
  // does not consume the reserve on a larger requested payload.
  const perCopyMiB = (Math.min(...available) - 2 ** 30) / (copies * 2 ** 20);
  const max = Math.floor((perCopyMiB - 4) / 1.01);
  if (mib > max) throw new Error('Insufficient free space for the transfer: --large-mib must be at most ' + Math.max(0, max) + ' with the reserve.');
}
