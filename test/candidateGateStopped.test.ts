import { afterEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { copyRuntimePins } from './helpers/runtimePinsFixture.js';
import { fixtureBin, fixtureToolPath, readerHome, sandboxedScript, scriptEnv, shellWord, systemTool } from './helpers/scriptEnv.js';

/**
 * scripts/candidate-gate.sh stopped while the server is making its agent
 * (HB-2123): the script in a sandbox of its own with the real CLI, against a
 * server of the test's own. Its other stops, with a stand-in for the CLI, are
 * in test/scriptsMinor.test.ts.
 */
vi.setConfig({ testTimeout: 60_000 });
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

// The signals go to the gate and all it started, its own process group, as a terminal sends them. `again`: one more
// each time the clean-up asks the server something for the first time (a closed terminal sends SIGHUP twice, a person
// presses Ctrl-C again), and node takes it though the gate does not. `readerGone`: what reads the gate's output died of
// the same Ctrl-C, as `live.mjs run` does.
it.each<[how: string, signal: NodeJS.Signals, code: number, also: { again?: boolean; readerGone?: boolean }]>([
  ['Ctrl-C', 'SIGINT', 130, {}],
  ['Ctrl-C, and again during the clean-up,', 'SIGINT', 130, { again: true }],
  ['Ctrl-C that ends the reader of its output too', 'SIGINT', 130, { readerGone: true }],
  ['a closed terminal', 'SIGHUP', 129, { again: true }],
])('%s while the server is making the agent, before it has answered: the gate leaves none behind', async (_how, signal, code, { again, readerGone }) => {
  const root = readerHome('hb-gate-stopped-'); dirs.push(root);
  const app = join(root, 'app'), bin = fixtureBin(root, dirs), home = join(root, 'home');
  for (const d of [join(app, 'scripts'), home]) mkdirSync(d, { recursive: true });
  copyFileSync('scripts/candidate-gate.sh', join(app, 'scripts/candidate-gate.sh'));
  copyRuntimePins(app);
  const shim = (name: string, body: string) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  shim('gate cli', `cd ${shellWord(resolve('.'))} && exec ${shellWord(process.execPath)} --import tsx src/cli.ts "$@"`);
  shim('docker', `case "$1 $2" in 'image inspect') [[ "$*" == *openclaw-version* ]] && echo 2026.7.1 ;; esac`);
  shim('sleep', 'exit 0');
  symlinkSync(process.execPath, join(bin, 'node'));
  const path = fixtureToolPath(bin, ['bash', 'cat', 'date', 'dirname', 'env', 'grep', 'head', 'od', 'rm', 'sed', 'seq', 'tail', 'touch', 'tr', 'wc']);

  let agents = [{ id: 'mine', name: 'Pantry', slug: 'pantry', state: 'RUNNING', role: 'owner' }], stop = () => {};
  const deleted: string[] = [], stopAt = new Set<string>();
  const stopped = (what: string) => stopAt.delete(what) && (stop(), true);
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const at = req.url!.split('?')[0]!;
      const say = (json: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(json));
      if (at === '/v1/config') say({ authMode: 'password' });
      else if (at === '/v1/ai-profiles') say([{ id: 'p1', name: 'First source', mine: true, kind: 'api_key', defaultSource: true }]);
      else if (at === '/v1/hosts') say([{ id: 'local', kind: 'local' }]);
      else if (at === '/v1/agents' && req.method === 'POST') { // made, and never answered
        agents.push({ id: 'made', name: JSON.parse(body).name, slug: 'made', state: 'PROVISIONING', role: 'owner' });
        if (again) for (const what of ['list', 'delete']) stopAt.add(what);
        stop();
      } else if (at === '/v1/agents') { if (!stopped('list')) say(agents); }
      else if (req.method === 'DELETE') { if (stopped('delete')) return; deleted.push(at); agents = agents.filter((a) => at !== `/v1/agents/${a.id}`); say({ ok: true }); }
      else say(agents.find((a) => at === `/v1/agents/${a.id}`) ?? {});
    });
  });
  await new Promise<void>((ok) => { server.listen(0, '127.0.0.1', ok); });
  try {
    const gate = spawn(systemTool('bash'), [sandboxedScript(join(app, 'scripts/candidate-gate.sh')), 'hatchabot-runtime:made-up'], {
      cwd: home, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: scriptEnv(home, path, { TMPDIR: home, HATCHABOT_CLI: join(bin, 'gate cli'), HATCHABOT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, HATCHABOT_TOKEN: 'fixture-cli-value' }),
    });
    stop = () => {
      if (readerGone) for (const s of [gate.stdout, gate.stderr]) s.destroy();
      process.kill(-gate.pid!, signal);
    };
    let out = '';
    for (const s of [gate.stdout, gate.stderr]) s.on('data', (d) => { out += d; });
    const ended = await new Promise((ok) => { gate.on('close', ok); });
    expect({ ended, left: agents.map((a) => a.name), deleted }, out).toEqual({ ended: code, left: ['Pantry'], deleted: ['/v1/agents/made'] });
    if (!readerGone) expect(out).toMatch(/Stopped while (gate-\S+) was being created: looking for it\.[^]*cleaned up: \1 deleted/);
  } finally { server.closeAllConnections(); server.close(); }
});
