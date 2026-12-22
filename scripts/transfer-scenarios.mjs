#!/usr/bin/env node
/**
 * Copies of an agent, end to end on a live install (scripts/live.mjs runs it):
 * clone, a template shared with its memory and imported, and a download that
 * is restored after the agent was deleted (the disaster path). Each copy must
 * run, be web-only when asked, and still find by MEANING a note written into
 * the original (a query that shares no word with it). No AI turns.
 *
 *   node scripts/transfer-scenarios.mjs [--keep] [--large-mib 200]
 *
 * Every agent it makes is named "zz transfer test …" and deleted at the end
 * unless --keep; the files it writes go in a temporary folder.
 */
import { mkdtempSync, rmSync, existsSync, statSync, openAsBlob, openSync, readSync, closeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkTransferSpace } from './transfer-space.mjs';
import { api, cleanupAgents, createAgent, hbt, inAgent, log, putFile, recalls, requireRoom, requireVersion, scenario, settle, sleep, summary, workspaceOf } from './live-lib.mjs';

const PREFIX = 'zz transfer test';
const keep = process.argv.includes('--keep');


// Made-up facts; each query shares no word with its note.
const DAILY = { file: 'zz-transfer-daily', text: 'Tuesday we planted three rows of garlic beside the greenhouse door.', query: 'which bulbs went into the ground near the glass building' };
const LONG = { text: 'The family reunion is always held at the lakeside cabin in late July.', query: 'where do the relatives gather each summer' };

export function largeSize(argv) {
  const i = argv.indexOf('--large-mib');
  const mib = i < 0 ? 200 : Number(argv[i + 1]);
  if (!Number.isSafeInteger(mib) || mib <= 192) throw new Error('--large-mib must exceed the legacy allowance of 192 MiB');
  return mib;
}

// Read only the bounded framing header. The import must exercise the stream format.
export function checkFrame(file) {
  const magic = 'HATCHABOT/2\n';
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(4 * 2 ** 20 + magic.length + 1);
    let n = 0, end = -1;
    while (n < buf.length && end < 0) {
      const got = readSync(fd, buf, n, Math.min(65536, buf.length - n));
      if (!got) break;
      end = buf.subarray(0, n + got).indexOf(10, Math.max(n, magic.length));
      n += got;
    }
    if (!buf.subarray(0, magic.length).equals(Buffer.from(magic)) || end < 0) throw new Error('Missing HATCHABOT/2 download header');
    const { bytes, manifest } = JSON.parse(buf.toString('utf8', magic.length, end));
    if (!Number.isSafeInteger(bytes) || bytes <= 192 * 2 ** 20 || statSync(file).size !== end + 1 + bytes || manifest?.state !== '') {
      throw new Error('Invalid declared volume length or manifest in framed download');
    }
  } finally { closeSync(fd); }
}

async function receive(file, path, ids, ops) {
  const r = await ops.api(path, { method: 'POST', raw: await openAsBlob(file) });
  const receipt = r.json;
  let id = receipt.agent?.id ?? receipt.operation?.agentId ?? (r.status === 201 ? receipt.id : undefined);
  if (id) ids.add(id);
  const operation = receipt.operation?.id ?? receipt.operation;
  if (typeof operation === 'string') {
    const deadline = performance.now() + 20 * 60_000;
    const operationPath = '/v1/operations/' + encodeURIComponent(operation);
    let missed = 0;
    for (;;) {
      // At the deadline, read this receipt once more for cleanup only. It may
      // have published its agent ID between polls, even after a signal.
      const remaining = Math.ceil(deadline - performance.now());
      const timeoutMs = remaining > 0 ? Math.min(15_000, remaining) : 15_000;
      const op = await ops.api(operationPath, { timeoutMs, signal: AbortSignal.timeout(timeoutMs) }).catch(() => undefined);
      const current = op?.status === 200 && op.json?.id === operation ? op.json : undefined;
      if (current?.agentId) { id = current.agentId; ids.add(id); }
      if (remaining <= 0) {
        throw new Error('Timed out waiting for transfer operation ' + operation + '. Check its receipt for cleanup.');
      }
      if (performance.now() >= deadline) continue; // The last request used the remaining time.
      if (!op || op.status >= 500) {
        if (++missed >= 30) throw new Error('Lost contact with transfer operation ' + operation);
      } else {
        missed = 0;
        if (!current) throw new Error('Cannot read transfer operation ' + operation);
        if (current.status === 'succeeded') break;
        if (!['running', 'queued', 'interrupted'].includes(current.status)) throw new Error('Transfer operation ' + operation + ': ' + current.status);
      }
      await ops.sleep(Math.min(2000, Math.max(0, deadline - performance.now())));
    }
  }
  if (r.status >= 300 || !id) throw new Error('Transfer failed (HTTP ' + r.status + ')');
  return id;
}

function download(id, file, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.HATCHABOT_CLI || 'hbt', ['download', id, '--out', file], {
      stdio: 'ignore', timeout: 20 * 60_000,
    });
    const stop = () => child.kill('SIGTERM');
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    child.on('error', reject);
    child.on('close', code => { signal?.removeEventListener('abort', stop); resolve({ code }); });
  });
}

async function volumeMiB(agent, run = inAgent) {
  const r = await run(agent, ['du', '-skx', '/home/node']);
  const kib = Number(/^(\d+)\s/.exec(r.out)?.[1]);
  if (r.code !== 0 || !Number.isSafeInteger(kib) || kib < 0) throw new Error('Cannot measure the source volume before writing a copy.');
  return Math.ceil(kib / 1024);
}

const defaults = { download, requireRoom, createAgent, inAgent, hbt, api, settle, sleep, checkTransferSpace };
export async function largeRoundTrip(work, mib, ops = defaults, signal) {
  await ops.requireRoom(2);
  await ops.checkTransferSpace(work, mib);
  const owned = new Set();
  const name = `${PREFIX} large ${Date.now().toString(36)}`;
  const file = join(work, 'large.hatchabot');
  const payload = '/home/node/transfer-check.bin';
  const checksum = async agent => {
    const r = await ops.inAgent(agent, ['sha256sum', payload]);
    const digest = /^([a-f0-9]{64})\s/.exec(r.out)?.[1];
    if (r.code !== 0 || !digest) throw new Error('Could not checksum the test payload inside the agent');
    return digest;
  };
  try {
    signal?.throwIfAborted();
    const src = await ops.createAgent(name, undefined, owned);
    owned.add(src.id);
    signal?.throwIfAborted();
    await ops.checkTransferSpace(work, mib + await volumeMiB(src, ops.inAgent), 4, src);
    signal?.throwIfAborted();
    const write = await ops.inAgent(src, ['dd', 'if=/dev/urandom', 'of=' + payload, 'bs=1048576', 'count=' + mib]);
    if (write.code !== 0) throw new Error('Writing the random payload failed');
    const before = await checksum(src);
    signal?.throwIfAborted();
    const expanded = Math.max(mib, await volumeMiB(src, ops.inAgent));
    await ops.checkTransferSpace(work, expanded, 2, src);
    signal?.throwIfAborted();
    const saved = await ops.download(src.id, file, signal);
    signal?.throwIfAborted();
    if (saved.code !== 0) throw new Error('Large download failed');
    checkFrame(file);
    // A successful Download leaves the agent stopped. Start it as the owner
    // would and read the payload inside its running container before deletion.
    const start = await ops.api('/v1/agents/' + src.id + '/start', { method: 'POST', body: {} });
    if (start.status >= 300) throw new Error(`Starting the source after download returned HTTP ${start.status}`);
    const running = await ops.settle(src.id, 'RUNNING');
    if (await checksum(running) !== before) throw new Error('The restarted source cannot read its original bytes');
    await cleanupAgents(owned, ops.api, ops.sleep);
    signal?.throwIfAborted();
    await ops.checkTransferSpace(work, Math.max(expanded, Math.ceil(statSync(file).size / 2 ** 20)), 3);
    signal?.throwIfAborted();
    const id = await receive(file, '/v1/agents/import', owned, ops);
    signal?.throwIfAborted();
    if (id === src.id) throw new Error('Import did not create a new agent');
    const after = await checksum(await ops.settle(id, 'RUNNING'));
    if (after === before) console.log('Large transfer verified (HATCHABOT/2, source restart, imported SHA-256): ' + after);
    return [['Start after download brought the source back with the payload intact', true], ['the new agent holds the same bytes', after === before]];
  } finally {
    try { rmSync(file, { force: true }); }
    finally { await cleanupAgents(owned, ops.api, ops.sleep); }
  }
}

async function main(work, mib, owned, signal) {
  const step = (name, fn) => { signal.throwIfAborted(); return scenario(name, fn); };
  let completed = false;
  await step('Large copy to keep: download, source restart and import beyond 192 MiB', async () => {
    const checks = await largeRoundTrip(work, mib, defaults, signal);
    completed = checks.every(([, ok]) => ok);
    return checks;
  });
  if (!completed) return;
  let src;
  await step('T0 set up: an agent with a daily note and a line in MEMORY.md', async () => {
    src = await createAgent(`${PREFIX} source`, undefined, owned);
    await putFile(src, `.openclaw/agents/${src.slug}/agent/memory`, `${DAILY.file}.md`, `# Daily note\n\n${DAILY.text}\n`);
    await putFile(src, `.openclaw/agents/${src.slug}/agent`, 'MEMORY.md', `# Memory\n\n- ${LONG.text}\n`);
    const r = await recalls(src, DAILY.file, DAILY.query);
    const m = await recalls(src, 'MEMORY.md', LONG.query);
    return [['it finds its daily note by meaning', r.ok, r.detail], ['and its MEMORY.md line', m.ok, m.detail]];
  });
  if (!src) return;

  await step('T1 clone, web-only: a faithful copy that finds both, and takes no bot', async () => {
    const r = await api(`/v1/agents/${src.id}/clone`, { method: 'POST', body: { name: `${PREFIX} clone`, telegram: false } });
    if (r.status !== 201) return [[`clone: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`, false]];
    owned.add(r.json.id);
    const c = await settle(r.json.id, 'RUNNING', 25);
    const d = await recalls(c, DAILY.file, DAILY.query), m = await recalls(c, 'MEMORY.md', LONG.query);
    const still = await recalls(src, DAILY.file, DAILY.query);
    return [
      ['the clone runs', c.state === 'RUNNING'],
      ['web-only: no Telegram link', !c.deepLink],
      ['it finds the daily note', d.ok, d.detail],
      ['and the MEMORY.md line', m.ok, m.detail],
      ['the original still finds it too', still.ok, still.detail],
    ];
  });

  await step('T2 a template shared with its memory, imported web-only: MEMORY.md came, the daily notes did not', async () => {
    const file = join(work, 'shared.template.hatchabot');
    const s = hbt(['share', src.id, '--out', file, '--include-memory']);
    if (s.code !== 0 || !existsSync(file)) return [[`share: ${s.out.slice(-300)}`, false]];
    const id = await receive(file, '/v1/agents/import?telegram=0&name=' + encodeURIComponent(PREFIX + ' import'), owned, defaults);
    const a = await settle(id, 'RUNNING', 25);
    const m = await recalls(a, 'MEMORY.md', LONG.query);
    const daily = await inAgent(a, ['test', '-e', `${workspaceOf(a)}/memory/${DAILY.file}.md`]);
    return [
      ['the import runs', a.state === 'RUNNING'],
      ['web-only: no Telegram link', !a.deepLink],
      ['it finds the MEMORY.md line', m.ok, m.detail],
      ['the daily notes stayed behind (a template carries MEMORY.md only)', daily.code !== 0],
    ];
  });

  await step('T3 download, delete, restore: the same agent comes back with its memory', async () => {
    const file = join(work, 'full.hatchabot');
    const expanded = await volumeMiB(src);
    await checkTransferSpace(work, expanded, 4, src);
    const d = await download(src.id, file, signal);
    signal.throwIfAborted();
    if (d.code !== 0 || !existsSync(file)) return [[`download failed (exit ${d.code ?? 'signal'})`, false]];
    await cleanupAgents(new Set([src.id]));
    owned.delete(src.id);
    signal.throwIfAborted();
    await checkTransferSpace(work, Math.max(expanded, Math.ceil(statSync(file).size / 2 ** 20)), 3);
    signal.throwIfAborted();
    const id = await receive(file, '/v1/agents/restore?async=1', owned, defaults);
    const a = await settle(id, 'RUNNING', 25);
    const dn = await recalls(a, DAILY.file, DAILY.query), m = await recalls(a, 'MEMORY.md', LONG.query);
    return [
      ['restored under its own name, running', a.name === src.name && a.state === 'RUNNING'],
      ['it finds the daily note', dn.ok, dn.detail],
      ['and the MEMORY.md line', m.ok, m.detail],
    ];
  });
}

export async function withTransferCleanup(run, { folder = tmpdir(), keepAgents = false, request = api, pause = sleep, signals = process } = {}) {
  const cancel = new AbortController();
  const interrupt = () => cancel.abort(new Error('Transfer interrupted'));
  const owned = new Set();
  const work = mkdtempSync(join(folder, 'hb-transfer-'));
  signals.on('SIGINT', interrupt);
  signals.on('SIGTERM', interrupt);
  try {
    await run(work, owned, cancel.signal);
    cancel.signal.throwIfAborted();
  } finally {
    try { if (!keepAgents || cancel.signal.aborted) await cleanupAgents(owned, request, pause); }
    finally {
      rmSync(work, { recursive: true, force: true });
      signals.off('SIGTERM', interrupt);
      signals.off('SIGINT', interrupt);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mib = largeSize(process.argv.slice(2));
  await requireVersion('2.208.0');
  await requireRoom(3);
  await checkTransferSpace(tmpdir(), mib);
  await withTransferCleanup((work, owned, signal) => main(work, mib, owned, signal), { keepAgents: keep });
  process.exitCode = summary() ? 0 : 1;
}
