import type { MockProvider } from '../../src/providers/mockProvider.js';
import type { ExecResult } from '../../src/providers/provider.js';

/** Pause or refuse a selected OpenClaw command. All other commands use the mock runtime as usual. */
export function onCommand(provider: MockProvider, before: (argv: string[], ref: string) => Promise<void | ExecResult> | ExecResult | void) {
  const exec = provider.exec.bind(provider);
  provider.exec = async (ref, argv, opts) => (await before(argv, ref)) ?? exec(ref, argv, opts);
}

/**
 * Run shell requests against a fixture or its simulated clock, with the caller's timeout.
 * `volume`: how a one-shot on an agent's volume (a stopped agent's) runs, given; the mock's own otherwise.
 */
export function onShell(provider: MockProvider, run: MockProvider['execShell'], opts: { volume?: (ref: string, script: string) => Promise<ExecResult> } = {}) {
  provider.execShell = run;
  if (opts.volume) provider.execShellOnVolume = opts.volume;
}
