import { closeSync, constants, existsSync, mkdtempSync, openSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { watch } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runChrome } from '../scripts/ui-chrome-pipe.mjs';
import { fixtureShell } from './helpers/scriptEnv.js';

it.each([false, true])('renews the stall timer and cleans up on the launch daemon (name reused: %s)', async reused => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-ui-deadline-'));
  const { cwd, env } = fixtureShell(dir, ['cat', 'rm', 'mkfifo']);
  const cli = join(dir, 'docker');
  // Daemon state survives an attached client's exit. Each live container takes commands
  // through its own FIFO. A stderr acknowledgement follows its marker on the same pipe.
  writeFileSync(cli, `#!/bin/sh
set -eu
if [ "$1" = context ]; then cat current; exit; fi
[ "$1" = --host ]; daemon=\${2##*/}; shift 2
case "$1" in
  run)
    [ "$2" = --name ]; name=$3; [ "$4" = --cidfile ]; cidfile=$5; label=$6
    case "$label" in desktop) id=${'1'.repeat(64)} ;; phone) id=${'2'.repeat(64)} ;; esac
    echo "$id" > "$cidfile"
    trap 'rm -f "$cidfile"; exit 143' TERM
    echo "$name" > "$label.name"; echo "$name" > "$daemon/$id"
    mkfifo "$label.input"
    exec 3<>"$label.input"
    : > "$label.ready"
    while read -r msg <&3; do
      case "$msg" in
        detach) exit 17 ;;
        done) rm "$daemon/$id"; exit 0 ;;
      esac
      printf '[INFO] "data-ui-running=%s"\\n' "$msg" >&2
      echo "seen $label $msg" >&2
    done ;;
  rm) [ "$2" = -f ]
      for file in "$daemon"/*; do
        [ -f "$file" ] || continue
        if [ "$file" = "$daemon/$3" ] || [ "$(cat "$file")" = "$3" ]; then rm "$file"; exit; fi
      done
      echo 'No such container' >&2; exit 1 ;;
esac
`, { mode: 0o700 });
  for (const engine of ['one', 'two']) mkdirSync(join(dir, engine));
  writeFileSync(join(dir, 'current'), 'unix:///one');
  const stops = new AbortController();
  const run = (label, ms) => runChrome(cli, [label], { label, timeoutMs: ms, cwd, env, signal: stops.signal })
    .then(() => 'done', err => err.message);
  const active = engine => readdirSync(join(dir, engine)).map(id => readFileSync(join(dir, engine, id), 'utf8').trim()).sort();
  const command = (label, msg) => {
    const fd = openSync(join(dir, label + '.input'), constants.O_WRONLY | constants.O_NONBLOCK);
    try { writeFileSync(fd, msg + '\n'); } finally { closeSync(fd); }
  };
  const messages = new Map();
  const progress = (label, msg) => new Promise(resolve => {
    messages.set('seen ' + label + ' ' + msg, resolve);
    command(label, msg);
  });
  const clients = [];
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(process.stderr, 'write').mockImplementation(line => { messages.get(String(line).trim())?.(); return true; });
    // fs.watch is armed before the client starts. The ready file is published after the engine opens its FIFO.
    async function start(label, ms) {
      const events = watch(dir);
      const ready = (async () => {
        for await (const event of events) if (event.filename === label + '.ready') return;
      })();
      const result = run(label, ms);
      clients.push(result);
      await Promise.race([ready, result.then(message => { throw new Error(message); })]);
      return readFileSync(join(dir, label + '.name'), 'utf8').trim();
    }
    const first = await start('desktop', 100);
    const other = await start('phone', 1000);
    expect(first).toMatch(/^hb-ui-chrome-[\da-f-]{36}$/);
    expect(active('one')).toEqual([first, other].sort());
    writeFileSync(join(dir, 'current'), 'unix:///two');
    await progress('desktop', 'first');
    await vi.advanceTimersByTimeAsync(80);
    await progress('desktop', 'pendingBody');
    await vi.advanceTimersByTimeAsync(80);
    await Promise.race([progress('desktop', 'lastScenario'), clients[0].then(msg => { throw new Error(msg); })]);
    expect(active('one')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(await clients[0]).toMatch(/desktop.*100 ms.*lastScenario/);
    expect(active('one')).toEqual([other]);
    // The engine reuses the phone's name before the old attachment reports an error.
    if (reused) {
      rmSync(join(dir, 'one', '2'.repeat(64)));
      writeFileSync(join(dir, 'one', '3'.repeat(64)), other);
    }
    command('phone', 'detach');
    expect(await clients[1]).toMatch(/phone.*17/);
    expect(readdirSync(join(dir, 'one'))).toEqual(reused ? ['3'.repeat(64)] : []);
    expect(active('one')).toEqual(reused ? [other] : []);
    expect(active('two')).toEqual([]);
  } finally {
    stops.abort(new Error('test finished'));
    await Promise.all(clients);
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ['a marker came', 'marker', true, undefined],
  ['none came', 'quiet', true, /desktop: Chrome logged none of the page's scenario markers/],
  ['none came, none asked for', 'quiet', false, undefined],
  ['none came, the page ran no scenario (the click-through names that)', 'empty', true, undefined],
])('a finished page that reported scenarios, none of whose markers came, is refused when they are asked for (HB-2088): %s', async (_case, mode, requireMarkers, refused) => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-ui-markers-'));
  const { cwd, env } = fixtureShell(dir, []);
  const cli = join(dir, 'docker');
  // Chrome's console line, as it logs one for a page with a profile folder; none, as for one off the record.
  writeFileSync(cli, `#!/bin/sh
if [ "$1" = context ]; then echo unix:///fixture; exit; fi
[ "$3" = run ] || exit 0
[ "$8" = marker ] && printf '%s\\n' '[1224/000000.000000:INFO:CONSOLE(1)] "data-ui-running=first", source: file:///w/page.html (1)' >&2
if [ "$8" = empty ]; then echo '<html data-ui-done="1" data-ui-results="[]">'
else echo '<html data-ui-done="1" data-ui-results="[{&quot;name&quot;:&quot;first&quot;,&quot;ok&quot;:true}]">'; fi
`, { mode: 0o700 });
  try {
    const result = runChrome(cli, [mode], { label: 'desktop', timeoutMs: 60_000, cwd, env, requireMarkers });
    if (refused) await expect(result).rejects.toThrow(refused);
    else await expect(result).resolves.toContain('data-ui-done="1"');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('the broad runner releases its pipes when a failed client leaves a helper holding stdout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-ui-retained-pipe-'));
  const cli = join(dir, 'docker'), helper = join(dir, 'helper-pid');
  const options = fixtureShell(dir, ['sleep']);
  writeFileSync(cli, `#!/bin/sh
if [ "$1" = context ]; then echo unix:///fixture; exit; fi
[ "$3" = run ] || exit 0
sleep 60 & echo "$!" > helper-pid
exit 17
`, { mode: 0o700 });
  try {
    const module = new URL('../scripts/ui-chrome-pipe.mjs', import.meta.url);
    const script = `import { runChrome } from ${JSON.stringify(module.href)};
      await runChrome(process.argv[1], [], { label: 'desktop', timeoutMs: 60_000 }).then(
        () => { throw Error('expected a failed Chrome client'); },
        err => { if (!err.message.includes('client exited (17)')) throw err; });`;
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, cli], {
      ...options, env: { ...options.env, NODE_V8_COVERAGE: '' },
    });
    expect(existsSync(helper)).toBe(true);
  } finally {
    if (existsSync(helper)) process.kill(Number(readFileSync(helper, 'utf8')), 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

it('the CI image pull can spend only the seconds remaining on the UI job clock', async () => {
  const yaml = readFileSync('.github/workflows/ci.yml', 'utf8');
  const step = yaml.match(/- name: Pull the pinned Chrome image\n\s+run: \|\n((?: {10}[^\n]+\n)+)/)?.[1];
  expect(step).toBeDefined();
  const dir = mkdtempSync(join(tmpdir(), 'hb-ui-pull-'));
  const { cwd, env } = fixtureShell(dir, []);
  try {
    const shim = (name, body) => writeFileSync(join(dir, 'bin', name), '#!/bin/sh\n' + body, { mode: 0o700 });
    shim('date', 'echo 130500');
    shim('timeout', 'echo "$@" > called');
    const shell = deadline => promisify(execFile)('/bin/bash', ['-ec', step], {
      cwd, env: { ...env, HB_UI_DEADLINE_MS: deadline, CONTAINER_CLI: 'fixture-engine' },
    });
    await expect(shell('130000')).rejects.toThrow();
    expect(existsSync(join(dir, 'called'))).toBe(false);
    await shell('143000');
    expect(readFileSync(join(dir, 'called'), 'utf8')).toMatch(/^--signal=KILL 12s fixture-engine pull [^ ]+@sha256:[a-f0-9]{64}\s*$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('interrupts an engine lookup already in progress before launching Chrome', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-ui-lookup-'));
  const { cwd, env } = fixtureShell(dir, ['sleep']);
  const cli = join(dir, 'docker'), stop = new AbortController();
  writeFileSync(cli, '#!/bin/sh\n[ "$1" = context ] || exit 9\n: > inspecting\nexec sleep 60\n', { mode: 0o700 });
  const events = watch(dir, { signal: stop.signal });
  const ready = (async () => {
    for await (const event of events) if (event.filename === 'inspecting') return;
  })();
  const result = runChrome(cli, [], { label: 'desktop', timeoutMs: 60_000, signal: stop.signal, cwd, env });
  try {
    await Promise.race([ready, result]);
    stop.abort(new Error('overall deadline'));
    await expect(result).rejects.toThrow(/desktop.*page load.*overall deadline/);
  } finally {
    stop.abort();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([10, 7])('charges server startup, retries and later windows to the same %i-minute limit', async minutes => {
  const minute = 60_000, stages = [];
  const listeners = new Map(['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'].map(name => [name, process.listeners(name)]));
  const argv = process.argv, exitCode = process.exitCode;
  let overall;
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    // CI's setup steps can leave less than the CLI's ten minutes.
    vi.stubEnv('HB_UI_DEADLINE_MS', String(Date.now() + (minutes === 10 ? 14 : minutes) * minute));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.doMock('../scripts/ui-page-server.mjs', () => ({ async runPageServer(_cli, _image, signal) {
      overall = signal;
      stages.push('server');
      await vi.advanceTimersByTimeAsync((minutes - 3) * minute);
    } }));
    vi.doMock('../scripts/ui-chrome-pipe.mjs', () => ({ async runChrome(_cli, _args, { label, signal }) {
      expect(signal).toBe(overall);
      expect(signal.aborted).toBe(false);
      stages.push(label);
      await vi.advanceTimersByTimeAsync(minute);
      signal.throwIfAborted();
      if (stages.length === 2) return '<html>'; // force an incomplete-DOM retry
      return '<html data-ui-done="1" data-ui-results="[]">';
    } }));
    process.argv = [argv[0], 'scripts/ui-clickthrough.mjs', '--with-server'];
    vi.resetModules();
    await import('../scripts/ui-clickthrough.mjs');
    expect(stages).toEqual(['server', 'desktop', 'desktop', 'phone 360']);
    expect(process.exitCode).toBe(1);
    expect(report).toHaveBeenCalledWith('overall UI deadline reached');
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    for (const [name, before] of listeners) {
      for (const fn of process.listeners(name)) if (!before.includes(fn)) process.off(name, fn);
    }
    vi.doUnmock('../scripts/ui-chrome-pipe.mjs');
    vi.doUnmock('../scripts/ui-page-server.mjs');
    vi.resetModules();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});
