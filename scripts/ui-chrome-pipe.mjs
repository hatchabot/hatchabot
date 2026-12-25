// Chrome's debugging pipe is NUL-delimited JSON. The container shell maps stdin and
// stdout onto Chrome's descriptors 3 and 4. No debugging port opens on the machine.
import { createInterface } from 'node:readline';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';

const execute = promisify(execFile);

function destroyPipes(child) {
  for (const pipe of child.stdio) pipe?.destroy();
}

// A wrapper's helper can keep an output pipe open after the wrapper exits.
// Bound both the engine command and our wait for its output.
async function engineCommand(cli, args, { signal, timeout, ...options }) {
  signal?.throwIfAborted();
  const work = execute(cli, args, options);
  const limit = AbortSignal.timeout(timeout);
  const stop = signal ? AbortSignal.any([signal, limit]) : limit;
  let abort;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      abort = () => {
        work.child.kill('SIGKILL');
        destroyPipes(work.child);
        work.child.unref();
        reject(stop.reason);
      };
      stop.addEventListener('abort', abort, { once: true });
    })]);
  } finally { stop.removeEventListener('abort', abort); }
}

async function waitForExit(exited, ms) {
  let timer;
  try { await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, ms); })]); }
  finally { clearTimeout(timer); }
}

function launchChrome(cli, engine, args, cwd, stdio) {
  const dir = mkdtempSync(join(resolve(engine.env.TMPDIR || tmpdir()), 'hb-chrome-id-'));
  const cidfile = join(dir, 'cid');
  const options = { env: engine.env, cwd };
  let child;
  try {
    child = spawn(cli, [...engine.flags, 'run', '--name', 'hb-ui-chrome-' + randomUUID(), '--cidfile', cidfile, ...args], { ...options, stdio });
  } catch (err) { rmSync(dir, { recursive: true, force: true }); throw err; }
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  function recordedId() {
    try { return readFileSync(cidfile, 'utf8').trim(); } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  async function remove() {
    // Some clients unlink their cidfile on exit. Keep the ID before signalling
    // one; if startup was still writing it, read the completed file after exit.
    let id;
    try { id = recordedId(); } finally {
      destroyPipes(child);
      if (child.kill('SIGTERM')) await waitForExit(exited, 500);
      if (child.kill('SIGKILL')) await waitForExit(exited, 1000);
      child.unref();
    }
    const fullId = /^[a-f0-9]{64}$/;
    if (!fullId.test(id)) id = recordedId() ?? id;
    if (id === undefined) return;
    if (!fullId.test(id)) throw new Error('Chrome engine returned an incomplete container ID');
    try { await engineCommand(cli, [...engine.flags, 'rm', '-f', id], { ...options, timeout: 5000 }); }
    catch (err) {
      if (!/No such container|no container with (?:name|ID).*found/i.test(err.stderr ?? '')) throw err;
    }
  }
  return { child, exited, remove, dispose };
}

const localSocket = endpoint => /^unix:\/\/\/(?!\/)[^\s?#]+$/.test(endpoint);

async function localEngine(cli, { signal, cwd, env: environment = process.env } = {}) {
  signal?.throwIfAborted();
  const { DOCKER_HOST: host, DOCKER_CONTEXT: context, ...env } = environment;
  if (host && !localSocket(host)) throw new Error('Page/server Chrome requires DOCKER_HOST to be a local Unix socket.');
  if (basename(cli) === 'podman') {
    if (env.CONTAINER_HOST || env.CONTAINER_CONNECTION) throw new Error('Page/server Chrome requires local Podman.');
    return { flags: ['--remote=false'], env };
  }
  // Inspect the selected context without a host override, then pin both commands
  // to the resolved socket even if the user switches context during the run.
  const { stdout } = await engineCommand(cli, ['context', 'inspect', ...(context ? [context] : []), '--format', '{{.Endpoints.docker.Host}}'],
    { cwd, env, signal, timeout: 15_000 });
  const endpoint = stdout.trim();
  if (!localSocket(endpoint)) throw new Error('Page/server Chrome requires a Docker context using a local Unix socket.');
  return { flags: ['--host', context ? endpoint : host || endpoint], env };
}

const loopbackAddress = port => '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0');

export function listenerInode(port, tcp = readFileSync('/proc/net/tcp', 'utf8')) {
  const address = loopbackAddress(port);
  const row = tcp.split('\n').map(line => line.trim().split(/\s+/)).find(fields => fields[1] === address && fields[3] === '0A');
  if (!row || !/^[1-9]\d*$/.test(row[9])) throw new Error('Could not identify the fixture loopback listener.');
  return row[9];
}

// Host networking can still select another namespace (e.g. rootless Docker).
// Require that container procfs shows this exact listening socket before exec.
const chromeEntrypoint = `address=$1 inode=$2
shift 2
awk -v addr="$address" -v inode="$inode" '$2 == addr && $4 == "0A" && $10 == inode { found=1 } END { exit !found }' /proc/net/tcp || {
  echo "Page/server Chrome must share the fixture loopback network namespace." >&2
  exit 1
}
exec "$(command -v chromium-browser || command -v chromium)" "$@" 3<&0 4>&1 1>&2`;

export async function openChrome(cli, image, port, inode, signal) {
  const engine = await localEngine(cli, { signal });
  signal?.throwIfAborted();
  const { child, exited, remove, dispose } = launchChrome(cli, engine, [
    '--rm', '-i', '--network', 'host', '--shm-size=1g', '--entrypoint', '/bin/sh', image,
    '-ec', chromeEntrypoint, 'sh', loopbackAddress(port), inode,
    '--no-sandbox', '--headless', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-first-run', '--disable-extensions',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--proxy-server=http://offline.invalid',
    '--proxy-bypass-list=<-loopback>;127.0.0.1:' + port, '--remote-debugging-pipe', '--window-size=1400,1000', 'about:blank',
  ], undefined, ['pipe', 'pipe', 'inherit']);
  let seq = 0, buf = '', closed;
  const pending = new Map(), events = [];
  const fail = err => {
    closed = err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.once('close', code => fail(new Error('Chrome container exited (' + code + ')')));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', data => {
    buf += data;
    let end;
    while ((end = buf.indexOf('\0')) >= 0) {
      const message = JSON.parse(buf.slice(0, end));
      buf = buf.slice(end + 1);
      if (!message.id) { events.push(message); continue; }
      const p = pending.get(message.id);
      if (!p) continue;
      pending.delete(message.id);
      if (message.error) p.reject(new Error(p.method + ': ' + message.error.message));
      else p.resolve(message.result);
    }
  });
  function send(method, params = {}, sessionId) {
    if (closed) return Promise.reject(closed);
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')); }, 20_000);
      pending.set(id, { method, resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
      child.stdin.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
  return { send, events, async close() {
    child.stdin.end(); // EOF on the debugging pipe ends Chrome.
    try {
      await waitForExit(exited, 5000);
      await remove();
    } finally { dispose(); }
  } };
}

/** A --dump-dom run needs a host deadline: Chrome's virtual clock can stop inside a body read. */
export async function runChrome(cli, args, { label, timeoutMs, signal, cwd, env = process.env, requireMarkers = false }) {
  let running = '(page load)', bytes = 0, markers = 0, timer;
  const stop = new AbortController();
  const interrupt = () => stop.abort(new Error(`${label} stopped on ${running} (${signal.reason.message})`));
  signal?.throwIfAborted();
  signal?.addEventListener('abort', interrupt, { once: true });
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stop.abort(new Error(`${label} stalled for ${timeoutMs} ms on ${running}`)), timeoutMs);
  };
  arm();
  try {
    const engine = await localEngine(cli, { signal: stop.signal, cwd, env });
    stop.signal.throwIfAborted();
    const { child, remove, dispose } = launchChrome(cli, engine, args, cwd, ['ignore', 'pipe', 'pipe']);
    const output = [];
    const log = createInterface({ input: child.stderr });
    log.on('line', line => {
      const marker = /\] "data-ui-running=(\w+)"/.exec(line);
      if (marker) { running = marker[1]; markers++; arm(); }
      else process.stderr.write(line + '\n');
    });
    try {
      await new Promise((resolve, reject) => {
        stop.signal.addEventListener('abort', () => reject(stop.signal.reason), { once: true });
        child.once('error', reject);
        child.once('exit', (code, sig) => {
          if (code !== 0) reject(new Error(`${label} Chrome client exited (${sig || code}) on ${running}`));
        });
        child.once('close', resolve); // A successful run still needs the last bytes of its output.
        child.stdout.on('data', chunk => {
          bytes += chunk.length;
          if (bytes <= 64 * 1024 * 1024) output.push(chunk);
          else stop.abort(new Error(`${label} DOM dump exceeded 64 MiB on ${running}`));
        });
      });
      const dom = Buffer.concat(output).toString('utf8');
      // A page that finished and reported scenarios, none of whose markers
      // came: its stall limit timed the whole window, not each scenario, and a
      // slow runner fails it at "(page load)" (HB-2088). Said, so it is never
      // silent again. A page that ran none is the click-through's to name.
      if (requireMarkers && !markers && /data-ui-done="/.test(dom) && !/data-ui-results="\[\]"/.test(dom)) {
        throw new Error(`${label}: Chrome logged none of the page's scenario markers, so its stall limit timed the whole window, not each scenario (the known cause: a headless Chrome with no profile folder of its own runs off the record, and logs no console message)`);
      }
      return dom;
    } catch (err) {
      try { await remove(); }
      catch (cleanup) { throw new Error(`${err.message}; removing Chrome failed: ${cleanup.message}`); }
      throw err;
    } finally { log.close(); dispose(); }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', interrupt);
  }
}
