import { findShellOperation } from '../../src/providers/mockShellOperations.js';

/** The JSON written to the private batch file by a console fixture's shell. */
export function consoleConfigBatch(script: string): Array<{ path: string; value: string[] }> | undefined {
  if (findShellOperation(script, 'container')?.name !== 'consoleConfigBatch') return undefined;
  const payload = /printf %s '((?:[^']|'\\'')*)' >/.exec(script);
  if (!payload) throw new Error('Expected a quoted batch for the console fixture');
  return JSON.parse(payload[1]!.replaceAll("'\\''", "'"));
}
