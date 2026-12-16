// Execute exactly the Node program sent over stdin, with an isolated container
// environment and a recording CLI. No process or network connection is opened.
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import type { RuntimeProvider } from '../../src/providers/provider.js';
import { expect, vi } from 'vitest';
const builtin = createRequire(import.meta.url);
export function capabilityContainer(script: string, answers: Record<string, unknown>, env: Record<string, string> = {}, version?: string) {
  const marker = " <<'HB_CAPABILITY_READ'\n";
  const program = script.split(marker)[1]?.split('\nHB_CAPABILITY_READ')[0];
  if (!program) throw new Error('Missing probe input');
  const calls: string[] = [];
  let stdout = '';
  runInNewContext(program, {
    Buffer, module: {}, process: { argv: ['node', '-'], env: { HB_CAPABILITY_TOOL_PATH: '/fixture-empty-bin', ...env } },
    console: { log: (out: string) => { stdout += out; } },
    require: (name: string) => name === '/usr/local/lib/node_modules/openclaw/package.json' ? { version } : name === 'node:fs' ? {
      opendirSync: () => { throw Object.assign(new Error('no directory'), { code: 'ENOENT' }); },
      statSync: () => { throw Object.assign(new Error('fixture tool is absent'), { code: 'ENOENT' }); },
    } : name !== 'node:child_process' ? builtin(name) : {
      execFileSync: (node: string, [cli, ...rest]: string[], opts: { killSignal: string }) => {
        expect([node, cli, opts.killSignal]).toEqual(['/usr/local/bin/node', '/usr/local/bin/openclaw', 'SIGKILL']);
        const cmd = rest.join(' ');
        calls.push(cmd);
        if (!(cmd in answers)) throw new Error('Unread fixture command');
        return JSON.stringify(answers[cmd]);
      },
    },
  });
  return { stdout, calls };
}

// Let lifecycle and HTTP tests answer only this reader. Other shell commands
// still exercise the normal MockProvider behavior.
export function stubCapabilityProbe(provider: Pick<RuntimeProvider, 'execShell'>, answer: RuntimeProvider['execShell']) {
  const shell = provider.execShell.bind(provider);
  const probe = vi.fn(answer);
  provider.execShell = (ref, script, opts) => script.includes('HB_CAPABILITY_READ') ? probe(ref, script, opts) : shell(ref, script, opts);
  return probe;
}
