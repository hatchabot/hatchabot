import type Database from 'better-sqlite3';

/**
 * §5.1 / §7.6: the control plane owns secrets; agents never do. Everything the
 * rest of the codebase touches is a `secretRef` string — the plaintext is only
 * resolved at the moment of injection into a runtime.
 *
 * LocalSecretStore shares SQLite transactions with the registry. A separate
 * backend must bring a durable cleanup record for staged and displaced keys
 * (HB-1809, tracked by HB-1815).
 */
export interface SecretStore {
  /** Synchronous operations participate in the registry transaction on this connection. */
  putWithRow?(db: Database.Database, ref: string, value: string, save: () => void): void;
  deleteOn?(db: Database.Database, ref: string): void;
  /** Provide a synchronous writer only when the row and secret share this connection. */
  writerOn?(db: Database.Database): ((ref: string, value: string) => void) | undefined;
  put(ref: string, value: string): Promise<void>;
  get(ref: string): Promise<string>;
  /** Remove only the pending submission with this exact stored value, atomically. */
  deleteIfValue?(ref: string, expected: string): Promise<void>;
  /** An absent value succeeds or raises SecretNotFoundError. Other errors require a retry. */
  delete(ref: string): Promise<void>;
}

export class SecretNotFoundError extends Error {
  constructor(ref: string) {
    super(`No secret stored under ref "${ref}"`);
    this.name = 'SecretNotFoundError';
  }
}

/** Safe to include in setup events even if the backend exception echoed the submitted value. */
export class ChatCredentialError extends Error {
  constructor(readonly code: 'CHAT_READ_FAILED' | 'CHAT_DECODE_FAILED' | 'CHAT_WRITE_FAILED' | 'PENDING_WRITE_FAILED' | 'PENDING_CLEAR_FAILED', message: string) {
    super(message);
    this.name = code;
  }
}
