import type { MockProvider } from '../../src/providers/mockProvider.js';

export function answerCommand(provider: MockProvider, command: string, stdout: string, code = 0, cutOff = false): void {
  provider.execResponses.set(command, { code, stdout, stderr: code ? stdout : '', ...(cutOff ? { timedOut: true } : {}) });
}
