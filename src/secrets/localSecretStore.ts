import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type Database from 'better-sqlite3';
import { envSettings } from '../config/envCatalog.js';
import { ChatCredentialError, SecretNotFoundError, type SecretStore } from './secretStore.js';

const ALGO = 'aes-256-gcm';

/**
 * Envelope-free AES-256-GCM at rest, keyed by HATCHABOT_SECRET_KEY.
 *
 * This is deliberately the simplest thing that keeps plaintext out of the DB
 * file and out of the workspace. It is not a substitute for a managed KMS —
 * swap in a GcpSecretStore before there is a second tenant.
 */
export class LocalSecretStore implements SecretStore {
  #key: Buffer;

  constructor(
    private readonly db: Database.Database,
    key: Buffer,
  ) {
    if (key.length !== 32) {
      throw new Error('Secret key must be 32 bytes (64 hex chars)');
    }
    this.#key = key;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS secrets (
        ref TEXT PRIMARY KEY,
        iv BLOB NOT NULL,
        tag BLOB NOT NULL,
        ciphertext BLOB NOT NULL
      )
    `);
  }

  /**
   * HATCHABOT_SECRET_KEY can be either 64 hex chars (used as the raw key) or
   * any passphrase (stretched to 32 bytes with scrypt). Either way, the same
   * value must be used every run — it decrypts everything in the store.
   */
  static keyFromEnv(env?: NodeJS.ProcessEnv): Buffer {
    const value = envSettings.secretKey.read(env);
    if (!value) {
      throw new Error(
        'HATCHABOT_SECRET_KEY is not set. A database with stored credentials needs the key they were stored with ' +
          '(a backup set from then has it, in secret-key.env): no other reads them. For a new install, use any passphrase, or generate a key with:\n' +
          "  node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"",
      );
    }
    if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex');
    // Static salt is acceptable here: this guards a local file against
    // casual reads, not against an attacker who already owns the box.
    return scryptSync(value, 'agentclaw-secret-store-v1', 32);
  }

  async put(ref: string, value: string): Promise<void> {
    this.putSync(ref, value);
  }

  putWithRow(db: Database.Database, ref: string, value: string, save: () => void): void {
    if (db !== this.db || !db.inTransaction) throw new Error('The credential needs its row transaction.');
    this.putSync(ref, value);
    save();
  }

  deleteOn(db: Database.Database, ref: string): void {
    if (db !== this.db) throw new Error('The credential must share its row database connection.');
    db.prepare('DELETE FROM secrets WHERE ref = ?').run(ref);
  }

  /** The synchronous writer is atomic with a row only on this connection. */
  writerOn(db: Database.Database): ((ref: string, value: string) => void) | undefined {
    return db === this.db ? this.putSync.bind(this) : undefined;
  }

  /** Include a local credential in a transaction on the shared SQLite connection. */
  putSync(ref: string, value: string): void {
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGO, this.#key, iv, { authTagLength: 16 });
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    this.db
      .prepare(
        `INSERT INTO secrets (ref, iv, tag, ciphertext) VALUES (?, ?, ?, ?)
         ON CONFLICT(ref) DO UPDATE SET iv = excluded.iv, tag = excluded.tag,
                                        ciphertext = excluded.ciphertext`,
      )
      .run(ref, iv, tag, ciphertext);
  }

  private read(ref: string): string {
    const row = this.db.prepare(`SELECT iv, tag, ciphertext FROM secrets WHERE ref = ?`).get(ref) as
      | { iv: Buffer; tag: Buffer; ciphertext: Buffer }
      | undefined;
    if (!row) throw new SecretNotFoundError(ref);
    const decipher = createDecipheriv(ALGO, this.#key, row.iv, { authTagLength: 16 });
    decipher.setAuthTag(row.tag);
    return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8');
  }

  async get(ref: string): Promise<string> {
    try { return this.read(ref); }
    catch (error) {
      if (error instanceof SecretNotFoundError) throw error;
      throw new ChatCredentialError('CHAT_READ_FAILED', 'Could not read a stored credential.');
    }
  }

  async deleteIfValue(ref: string, expected: string): Promise<void> {
    this.db.transaction(() => {
      try {
        if (this.read(ref) === expected) this.db.prepare('DELETE FROM secrets WHERE ref = ?').run(ref);
      } catch (error) { if (!(error instanceof SecretNotFoundError)) throw error; }
    }).immediate();
  }

  async delete(ref: string): Promise<void> {
    this.db.prepare(`DELETE FROM secrets WHERE ref = ?`).run(ref);
  }
}
