import { MockProvider } from '../../src/providers/mockProvider.js';
import type { ExecResult } from '../../src/providers/provider.js';

export interface ScriptOptions { timeoutMs?: number; secret?: boolean; readOnly?: boolean }

/**
 * The mock provider with `run` in place of its recorded answers, for the
 * shell scripts a test is about: in the container and in a one-shot on the
 * volume alike, most often the real bash over a folder that stands for the
 * agent's volume (`readOnly`: Hatchabot mounts it so for a script that only
 * reads). A script `run` has no answer for (undefined) is the mock's.
 */
export class ScriptAgent extends MockProvider {
  constructor(readonly run: (script: string, opts: ScriptOptions, ref: string) => ExecResult | undefined | Promise<ExecResult | undefined>) { super(); }
  override async execShell(ref: string, script: string, opts: ScriptOptions = {}): Promise<ExecResult> {
    return (await this.run(script, opts, ref)) ?? super.execShell(ref, script, opts);
  }
  override async execShellOnVolume(ref: string, script: string, opts: ScriptOptions = {}): Promise<ExecResult> {
    return (await this.run(script, opts, ref)) ?? super.execShellOnVolume(ref, script, opts);
  }
}
