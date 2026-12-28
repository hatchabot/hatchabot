import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_HOME } from '../../src/orchestrator/files/agentFiles.js';
import type { MockProvider } from '../../src/providers/mockProvider.js';
import { onShell } from './modelCommands.js';
import { fixtureShell, putPath } from './scriptEnv.js';

/**
 * An agent's workspace in a folder of the test's: the scripts that read and write its core files
 * run for real there, and `dir`/home stands for the agent's home. Answers the workspace's folder.
 */
export function agentFilesOnDisk(provider: MockProvider, runtimeRef: string, slug: string, dir: string): string {
  const workspace = join(dir, 'home', '.openclaw', 'agents', slug, 'agent');
  mkdirSync(workspace, { recursive: true });
  const shell = fixtureShell(dir, ['bash', 'node', 'head', 'cat', 'base64', 'sha256sum', 'wc', 'mv', 'rm', 'ln', 'od', 'tr', 'realpath', 'cut', 'mkdir', 'chmod', 'stat', 'cp']);
  const run = (script: string) => {
    try { return { code: 0, stdout: execFileSync('bash', ['-c', putPath(script, AGENT_HOME, join(dir, 'home'))], { ...shell, encoding: 'utf8', maxBuffer: 16 << 20 }), stderr: '' }; }
    catch (err) { const e = err as { status?: number; stdout?: string; stderr?: string }; return { code: e.status ?? 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') }; }
  };
  const original = provider.execShell.bind(provider);
  onShell(provider, async (ref, script, opts) => (ref === runtimeRef && script.includes(AGENT_HOME) ? run(script) : original(ref, script, opts)));
  return workspace;
}
