import { redactConsoleIdentities } from '../../domain/consoleIdentityShape.js';
import { redactSecrets } from '../../domain/redact.js';
import { diagnosticCredentials } from './diagnosticCredentials.js';
import { type HookKeys, runtimeHookValues } from './runtimeHookKeys.js';
import type { ProvisionDeps } from './provisionDeps.js';

const RECORD_BYTES = 2000;
export const HOOK_CAPTURE_BYTES = 8192;
const tooLong = '[output omitted: over 2000 bytes]';

/** Resolve only this agent's credentials, on demand, including after a process restart. Never mint a replacement to mask a key. */
export async function redactHookDetail(deps: Pick<ProvisionDeps, 'store' | 'secrets'>, id: string, keys: HookKeys | undefined, text: string): Promise<string> {
  if (!text) return '';
  if (text.length > HOOK_CAPTURE_BYTES || Buffer.byteLength(text) > HOOK_CAPTURE_BYTES) return tooLong;
  const lastLine = text.trimEnd().split('\n').at(-1) ?? '';
  if (Buffer.byteLength(lastLine) > RECORD_BYTES) return tooLong;
  if (!keys) return '[output omitted: credentials unavailable for redaction]';
  try {
    const values = await diagnosticCredentials(deps, id);
    values.push(...runtimeHookValues(keys, text, values));
    const masked = redactSecrets(redactConsoleIdentities(text, values, '***'));
    // Redact the complete capture before selecting a line. A slice of a credential can lose its identifying context.
    const diagnostic = Buffer.byteLength(text) > RECORD_BYTES
      ? (masked.trimEnd().split('\n').at(-1) ?? '') + (masked.endsWith('\n') ? '\n' : '')
      : masked;
    return diagnostic.slice(-500);
  } catch {
    return '[output omitted: credentials unavailable for redaction]';
  }
}
