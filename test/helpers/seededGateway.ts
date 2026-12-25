import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import type { RuntimeSpec } from '../../src/providers/provider.js';
import { LocalDockerProvider } from '../../src/providers/localDockerProvider.js';
import { renderSeedScript } from '../../src/openclaw/seedScript.js';
import { fixtureShell, shellWord } from './scriptEnv.js';

// The provider sends its complete seed to a recording Docker CLI. Replay it in
// the existing fixture home. The OpenClaw stand-in persists config commands.
export function seededGateway(root: string, old: string) {
  const file = join(root, '.openclaw/openclaw.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ gateway: { auth: { mode: 'token', token: old } } }));
  const auth = () => JSON.parse(readFileSync(file, 'utf8')).gateway.auth;
  const options = fixtureShell(root, ['bash', 'cat', 'cp', 'grep', 'mkdir', 'node', 'rm', 'touch', 'ls', 'tail', 'mktemp', 'rmdir']);
  const docker = join(root, 'fixture-docker');
  // fixtureShell's PATH written into the shim (HB-1915 review, 14): the provider runs docker with the service's own
  // environment, and a folder worked out from the shim's name split where its path had a colon. It records the cat found there.
  writeFileSync(docker, `#!/bin/sh\nexport HOME="\${0%/*}" PATH=${shellWord(options.env.PATH!)}\ncommand -v cat >> "\${0%/*}/resolved"\ncase "$*" in *seed.sh*) cat > "\${0%/*}/payload" ;; esac\nexit 0\n`, { mode: 0o700 });
  const cli = join(root, 'bin/openclaw');
  writeFileSync(cli, '#!' + process.execPath + '\n' + `
    const fs = require('node:fs'), args = process.argv.slice(2);
    const file = process.env.HOME + '/.openclaw/openclaw.json';
    const config = JSON.parse(fs.readFileSync(file));
    if (args[0] === 'config' && args[1] === 'set') {
      const entries = args[2] === '--batch-file' ? JSON.parse(fs.readFileSync(args[3]))
        : args[2] === '--batch-json' ? JSON.parse(args[3]) : [{ path: args[2], value: args[3] }];
      for (const { path, value } of entries) {
        const parts = path.split('.');
        let parent = config;
        for (const key of parts.slice(0, -1)) parent = parent[key] ??= {};
        parent[parts.at(-1)] = value;
      }
    } else if (args[0] === 'agents' && args[1] === 'bind') {
      const [channel, accountId] = args[args.indexOf('--bind') + 1].split(':');
      (config.bindings ??= []).push({ agentId: args[args.indexOf('--agent') + 1], match: { channel, accountId } });
    }
    fs.writeFileSync(file, JSON.stringify(config));`, { mode: 0o700 });
  const provision = async (spec: RuntimeSpec) => {
    const provider = new LocalDockerProvider({ docker, image: 'fixture', env: options.env, volumeEvent: () => {} });
    await provider.provision({ ...spec, renderSeedScript, previousRef: 'docker://hatchabot-fixture', predecessorRef: 'docker://hatchabot-fixture' });
    // Each run of the shim found the fixture's cat, on fixtureShell's PATH.
    const resolved = readFileSync(join(root, 'resolved'), 'utf8').trim().split('\n');
    if (resolved.some((cat) => cat !== join(root, 'bin', 'cat'))) throw new Error(`The Docker shim ran another cat: ${resolved.join(', ')}`);
    const { script, files } = JSON.parse(gunzipSync(readFileSync(join(root, 'payload'))).toString('utf8'));
    mkdirSync(join(root, '.openclaw/agents', spec.slug, 'agent'), { recursive: true });
    mkdirSync(join(root, 'tmp'));
    for (const [name, data] of Object.entries(files)) {
      const dest = join(root, 'seed/workspace', name);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, String(data));
    }
    const paths: Record<string, string> = { '/home/node': root, '/seed': join(root, 'seed'), '/tmp': join(root, 'tmp'),
      '/usr/local/bin:/usr/bin:/bin': options.env.PATH!, '/usr/local/bin/node': process.execPath,
      '/usr/local/bin/openclaw': cli, '/opt/hatchabot': join(root, 'image'), '/usr/bin/': join(root, 'bin') + '/' };
    const body = script.replace(/\/usr\/local\/bin:\/usr\/bin:\/bin|\/usr\/local\/bin\/(?:node|openclaw)|\/opt\/hatchabot|\/usr\/bin\/|\/home\/node|\/seed|\/tmp/g, (path: string) => paths[path]!);
    const scriptFile = join(root, 'seed.sh');
    writeFileSync(scriptFile, body);
    // Only a status is reported. The shell and its diagnostics can carry the fixture key.
    await promisify(execFile)('/bin/bash', [scriptFile], options).catch(() => { throw new Error('Fixture workspace seed failed.'); });
  };
  return { auth, provision };
}
