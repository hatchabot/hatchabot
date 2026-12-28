import { hashToken } from './tokenHash.js';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { LocalAccount } from '../domain/types.js';
import { REMOVED_OWNER } from './connectionStore.js';
import { noteUse, useIsDue } from './lastUse.js';
import { assertAccountsModeSupported } from './machineOwner.js';
import { tombstoneStillNamed } from './usageStore.js';

export interface LocalAccountRow {
  id: string;
  username: string;
  display_name: string | null;
  pw_hash: string;
  pw_salt: string;
  host_owner: number;
  disabled: number;
  created_at: string;
  claim_code: string | null;
  claim_expires: string | null;
  recovery_hash?: string | null;
  recovery_salt?: string | null;
  recovery_created?: string | null;
}

export function rowToLocalAccount(r: LocalAccountRow): LocalAccount {
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name ?? undefined,
    pwHash: r.pw_hash,
    pwSalt: r.pw_salt,
    hostOwner: !!r.host_owner,
    disabled: !!r.disabled,
    createdAt: r.created_at,
    claimCode: r.claim_code ?? undefined,
    claimExpires: r.claim_expires ?? undefined,
    recoveryHash: r.recovery_hash ?? undefined,
    recoverySalt: r.recovery_salt ?? undefined,
    recoveryCreatedAt: r.recovery_created ?? undefined,
  };
}

export type SecondFactorKind = 'passkey' | 'totp' | 'backup';
export interface SecondFactorRow {
  id: string; ownerId: string; kind: SecondFactorKind; label?: string; credentialId?: string; rpId?: string;
  data: string; signCount: number; lastStep?: number; createdAt: string; confirmedAt?: string; lastUsedAt?: string;
}
export function rowToSecondFactor(r: any): SecondFactorRow {
  return {
    id: r.id, ownerId: r.owner_id, kind: r.kind, label: r.label ?? undefined, credentialId: r.credential_id ?? undefined,
    rpId: r.rp_id ?? undefined, data: r.data, signCount: r.sign_count ?? 0, lastStep: r.last_step ?? undefined,
    createdAt: r.created_at, confirmedAt: r.confirmed_at ?? undefined, lastUsedAt: r.last_used_at ?? undefined,
  };
}

/** Seen this long after it was made, a local account has been used (Store.localAccountNeverUsed). */
export const FIRST_USE_MS = 10_000;

/** Local credentials, second factors, session changes and the account directory on Store's connection. */
export class AccountStore {
  /**
   * `forgetOwnerRows`: what is only the account's in other features' tables,
   * deleted by each table's own store (OWNER_CLEANUP, src/store/ownerCleanup.ts).
   */
  constructor(private readonly db: Database.Database, private readonly forgetOwnerRows: (ownerId: string) => void) {}

  assertAccountsModeSupported(): void {
    assertAccountsModeSupported(this.db);
  }

  /** Each live compact sign-in lock occupies one row, indexed by bucket. */
  liveTypedNameLocks(now: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM rate_hits WHERE bucket GLOB 'signin:name-lock:*' AND at >= ?").get(now) as { n: number }).n;
  }

  /** Latest live expiry across a name's regular and compact lock, using the bucket index. */
  nameLockUntil(regular: string, compact: string, now: number): number | null {
    const row = this.db.prepare('SELECT MAX(at) AS until FROM rate_hits WHERE bucket IN (?, ?) AND at >= ?')
      .get(regular, compact, now) as { until: number | null };
    return row.until;
  }

  countLocalAccounts(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM local_accounts`).get() as { n: number }).n;
  }

  /** Usernames are matched case-insensitively; stored as given for display. */
  localAccountByUsername(username: string): LocalAccount | undefined {
    const r = this.db
      .prepare(`SELECT * FROM local_accounts WHERE lower(username) = lower(?)`)
      .get(username) as LocalAccountRow | undefined;
    return r ? rowToLocalAccount(r) : undefined;
  }

  listLocalAccounts(): LocalAccount[] {
    return (
      this.db.prepare(`SELECT * FROM local_accounts ORDER BY host_owner DESC, created_at`).all() as LocalAccountRow[]
    ).map(rowToLocalAccount);
  }

  insertLocalAccount(a: LocalAccount): void {
    this.db
      .prepare(
        `INSERT INTO local_accounts (id, username, display_name, pw_hash, pw_salt, host_owner, disabled, created_at, claim_code, claim_expires)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(a.id, a.username, a.displayName ?? null, a.pwHash, a.pwSalt, a.hostOwner ? 1 : 0, a.disabled ? 1 : 0, a.createdAt, a.claimCode ?? null, a.claimExpires ?? null);
  }

  /** Claiming sets the password and burns the code in one step. */
  claimLocalAccount(id: string, pwHash: string, pwSalt: string): void {
    this.db
      .prepare(`UPDATE local_accounts SET pw_hash = ?, pw_salt = ?, claim_code = NULL, claim_expires = NULL WHERE id = ?`)
      .run(pwHash, pwSalt, id);
  }

  /**
   * Arm a one-time link for an EXISTING account: the reset path. It reuses the
   * invitation mechanism — claiming sets the password and burns the code —
   * and the current password keeps working until the link is used, so asking
   * for a reset never locks anybody out on its own.
   */
  setLocalAccountClaim(id: string, code: string | null, expires: string | null, expectedCode?: string | null): boolean {
    const sql = 'UPDATE local_accounts SET claim_code = ?, claim_expires = ? WHERE id = ?';
    const result = expectedCode === undefined ? this.db.prepare(sql).run(code, expires, id)
      : this.db.prepare(sql + ' AND claim_code IS ?').run(code, expires, id, expectedCode);
    return result.changes === 1;
  }

  /**
   * With `ifHash`: only while the stored hash is still that one (the password
   * the caller checked), as one compare-and-swap. A change proved with the
   * old password must not overwrite a reset made while it was being checked
   * (#199). False when it was not stored.
   */
  setLocalAccountPassword(id: string, pwHash: string, pwSalt: string, ifHash?: string): boolean {
    // A new password makes any pending reset link moot (it outlived the change).
    const sql = `UPDATE local_accounts SET pw_hash = ?, pw_salt = ?, claim_code = NULL, claim_expires = NULL WHERE id = ?`;
    return ifHash === undefined
      ? this.db.prepare(sql).run(pwHash, pwSalt, id).changes === 1
      : this.db.prepare(`${sql} AND pw_hash = ?`).run(pwHash, pwSalt, id, ifHash).changes === 1;
  }

  /**
   * Recovery with a code, as one compare-and-swap: the new password and the
   * new recovery code are stored only if the code that was checked is still
   * the account's (and the account is not disabled), and that spends it. Two
   * requests with one code at once: exactly one gets true (#8).
   */
  recoverLocalAccount(id: string, spentRecoveryHash: string, pw: { hash: string; salt: string }, recovery: { hash: string; salt: string }): boolean {
    return this.db
      .prepare(
        `UPDATE local_accounts SET pw_hash = ?, pw_salt = ?, claim_code = NULL, claim_expires = NULL,
           recovery_hash = ?, recovery_salt = ?, recovery_created = ?
         WHERE id = ? AND recovery_hash = ? AND disabled = 0`,
      )
      .run(pw.hash, pw.salt, recovery.hash, recovery.salt, new Date().toISOString(), id, spentRecoveryHash).changes === 1;
  }

  /**
   * Replace (or, with null, remove) an account's recovery code hash. With
   * `ifPwHash`: only while the password is still the one the caller checked
   * (#199). False when it was not stored.
   */
  setLocalAccountRecovery(id: string, hash: string | null, salt: string | null, ifPwHash?: string): boolean {
    const sql = `UPDATE local_accounts SET recovery_hash = ?, recovery_salt = ?, recovery_created = ? WHERE id = ?`;
    const created = hash ? new Date().toISOString() : null;
    return ifPwHash === undefined
      ? this.db.prepare(sql).run(hash, salt, created, id).changes === 1
      : this.db.prepare(`${sql} AND pw_hash = ?`).run(hash, salt, created, id, ifPwHash).changes === 1;
  }

  insertSecondFactor(f: { id: string; ownerId: string; kind: SecondFactorKind; label?: string; credentialId?: string; rpId?: string; data: string; signCount?: number; confirmed?: boolean }): void {
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO second_factors (id, owner_id, kind, label, credential_id, rp_id, data, sign_count, created_at, confirmed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(f.id, f.ownerId, f.kind, f.label ?? null, f.credentialId ?? null, f.rpId ?? null, f.data, f.signCount ?? 0, now, f.confirmed === false ? null : now);
  }
  /** A person's factors. Unfinished enrolments only when asked for. */
  listSecondFactors(ownerId: string, opts: { kind?: SecondFactorKind; unconfirmed?: boolean } = {}): SecondFactorRow[] {
    const rows = this.db.prepare(
      `SELECT * FROM second_factors WHERE owner_id = ?${opts.kind ? ' AND kind = ?' : ''}${opts.unconfirmed ? '' : ' AND confirmed_at IS NOT NULL'} ORDER BY created_at`,
    ).all(...(opts.kind ? [ownerId, opts.kind] : [ownerId])) as any[];
    return rows.map(rowToSecondFactor);
  }
  confirmSecondFactor(id: string): void {
    this.db.prepare(`UPDATE second_factors SET confirmed_at = ? WHERE id = ?`).run(new Date().toISOString(), id);
  }
  /** After a good passkey sign-in: its counter and when. */
  touchPasskey(id: string, signCount: number): void {
    this.db.prepare(`UPDATE second_factors SET sign_count = ?, last_used_at = ? WHERE id = ?`).run(signCount, new Date().toISOString(), id);
  }
  /**
   * Record the TOTP step a code was accepted for, only if it is later than
   * the last one: false means that code (or a later one) was already used.
   */
  advanceTotpStep(id: string, step: number): boolean {
    const r = this.db.prepare(`UPDATE second_factors SET last_step = ?, last_used_at = ? WHERE id = ? AND (last_step IS NULL OR last_step < ?)`)
      .run(step, new Date().toISOString(), id, step);
    return r.changes === 1;
  }
  /** Spend a backup code: true only for the one request that deletes its row. */
  spendBackupCode(ownerId: string, hash: string): boolean {
    return this.db.prepare(`DELETE FROM second_factors WHERE owner_id = ? AND kind = 'backup' AND data = ?`).run(ownerId, hash).changes === 1;
  }
  /**
   * A new set of backup codes in place of the old, in one transaction: a
   * failure part-way leaves the saved set whole (B094).
   */
  replaceBackupCodes(ownerId: string, hashes: string[]): void {
    this.db.transaction(() => {
      this.deleteSecondFactors(ownerId, 'backup');
      for (const data of hashes) this.insertSecondFactor({ id: `sf-${randomUUID()}`, ownerId, kind: 'backup', data });
    })();
  }
  deleteSecondFactor(ownerId: string, id: string): boolean {
    return this.db.prepare(`DELETE FROM second_factors WHERE owner_id = ? AND id = ?`).run(ownerId, id).changes === 1;
  }
  deleteSecondFactors(ownerId: string, kind?: SecondFactorKind, opts: { unconfirmedOnly?: boolean } = {}): number {
    return this.db.prepare(`DELETE FROM second_factors WHERE owner_id = ?${kind ? ' AND kind = ?' : ''}${opts.unconfirmedOnly ? ' AND confirmed_at IS NULL' : ''}`)
      .run(...(kind ? [ownerId, kind] : [ownerId])).changes;
  }

  /** The generation of this person's second factors a public pass must carry; 0 until the first bump. */
  secondFactorGeneration(ownerId: string): number {
    const row = this.db.prepare(`SELECT gen FROM second_factor_generations WHERE owner_id = ?`).get(ownerId) as { gen: number } | undefined;
    return row?.gen ?? 0;
  }
  /** "Sign out everywhere" forgets the browsers too: the next sign-in from each is announced again. */
  forgetDevices(ownerId: string): void {
    this.db.prepare(`DELETE FROM known_devices WHERE owner_id = ?`).run(ownerId);
  }

  recordSecurity(kind: string, ownerId: string | undefined, detail: Record<string, unknown> = {}): void {
    this.db.prepare(`INSERT INTO security_log (at, kind, owner_id, detail) VALUES (?, ?, ?, ?)`)
      .run(new Date().toISOString(), kind, ownerId ?? null, JSON.stringify(detail).slice(0, 2000));
    // A year of record, and never more than 20,000 rows: a flood of failures must not fill the disk.
    if (Math.random() < 0.02) {
      this.db.prepare(`DELETE FROM security_log WHERE at < ?`).run(new Date(Date.now() - 365 * 86_400_000).toISOString());
      this.db.prepare(`DELETE FROM security_log WHERE id <= (SELECT MAX(id) FROM security_log) - 20000`).run();
    }
  }

  markSecurityNoticeSeen(ownerId: string, id: string): boolean {
    return this.db.prepare(`UPDATE security_notices SET seen_at = ? WHERE owner_id = ? AND id = ? AND seen_at IS NULL`).run(new Date().toISOString(), ownerId, id).changes === 1;
  }

  /**
   * Spend a sign-in link's nonce: true the first time, false ever after (a
   * replay). One INSERT, so two requests racing with the same link cannot
   * both win. Rows past keep_until are pruned here.
   */
  spendSigninNonce(nonce: string, sub: string, keepUntilMs: number, now = Date.now()): boolean {
    this.db.prepare(`DELETE FROM signin_links WHERE keep_until < ?`).run(now);
    const r = this.db
      .prepare(`INSERT OR IGNORE INTO signin_links (nonce, sub, used_at, keep_until) VALUES (?, ?, ?, ?)`)
      .run(nonce, sub.slice(0, 200), new Date(now).toISOString(), keepUntilMs);
    return r.changes === 1;
  }

  /** End every session this owner has, everywhere: cookies minted under an older epoch are refused. Returns the new epoch. */
  bumpSessionEpoch(ownerId: string): number {
    const row = this.db
      .prepare(
        `INSERT INTO session_epochs (owner_id, epoch, bumped_at) VALUES (?, 1, ?)
         ON CONFLICT(owner_id) DO UPDATE SET epoch = session_epochs.epoch + 1, bumped_at = excluded.bumped_at
         RETURNING epoch`,
      )
      .get(ownerId, new Date().toISOString()) as { epoch: number };
    return row.epoch;
  }

  deleteLocalAccount(id: string): void {
    // Their CLI tokens must die with them: ownerForCliToken only checks the
    // hash and expiry, so a leftover row would keep authenticating as an owner
    // who no longer exists (audit 2026-09-16).
    this.db.transaction(() => {
      // …and their browser sessions, by generation rather than by the row's
      // absence alone (review, 2026-09-29).
      this.bumpSessionEpoch(id);
      this.db.prepare(`DELETE FROM cli_tokens WHERE owner_id = ?`).run(id);
      // Their account-level Telegram link too: kept, it made a re-created
      // account unable to link the same Telegram ever again (night review).
      this.db.prepare(`DELETE FROM accounts WHERE owner_id = ?`).run(id);
      // Their second factors and remembered browsers: a re-created account of
      // the same name must not inherit them.
      this.db.prepare(`DELETE FROM second_factors WHERE owner_id = ?`).run(id);
      this.db.prepare(`DELETE FROM known_devices WHERE owner_id = ?`).run(id);
      this.db.prepare(`DELETE FROM security_notices WHERE owner_id = ?`).run(id);
      // Their notices of Google access to remove by hand: nobody is left to read them (HB-1336).
      this.db.prepare(`DELETE FROM connection_cleanups WHERE owner_id = ? AND given_up_at IS NOT NULL`).run(id);
      // Their tokens still being ended: the pass goes on asking Google, with
      // nobody to tell or to show it to when it gives up (REMOVED_OWNER), so
      // such a one is then dropped, not kept as a notice.
      this.db.prepare(`UPDATE connection_cleanups SET owner_id = ? WHERE owner_id = ?`).run(REMOVED_OWNER, id);
      // The names and kinds of the sources they deleted (HB-1179), but for
      // one that another account's usage still names: a source they shared
      // that another account's agent ran on is billed by it there (as a
      // plan's, not API) until that usage goes. That one is nobody's now, and
      // the prune gives it up with that usage (review). Their own deleted
      // agents' readings keep none (review).
      this.db.prepare(`DELETE FROM ai_profile_tombstones WHERE owner_id = @owner AND NOT ${tombstoneStillNamed(true)}`).run({ owner: id });
      this.db.prepare(`UPDATE ai_profile_tombstones SET owner_id = NULL WHERE owner_id = ?`).run(id);
      // What else is only theirs: their drafts, preferences, dismissals,
      // proposals, classes, to-dos and the like, kept for good before
      // (HB-1742). Here, so a delete that fails leaves every row.
      this.forgetOwnerRows(id);
      this.db.prepare(`DELETE FROM local_accounts WHERE id = ?`).run(id);
    })();
  }

  /**
   * Record/refresh a signed-in account so shares can be addressed by email.
   * Run on every signed-in request. Its first row and a changed address are
   * what a share is sent to: written, or the request is refused. When it was
   * last seen is only noted (lastUse.ts), once that is due: sooner while the
   * account counts as never used (Store.localAccountNeverUsed), or when
   * another account with its address was seen since (Store.ownerForEmail
   * takes the one seen last).
   */
  recordAccount(ownerId: string, email?: string): void {
    const now = Date.now();
    const was = this.db
      .prepare(
        `SELECT a.email, a.last_seen, l.created_at, EXISTS (SELECT 1 FROM accounts o
           WHERE o.email = a.email COLLATE NOCASE AND o.owner_id != a.owner_id AND o.last_seen >= a.last_seen) AS behind
         FROM accounts a LEFT JOIN local_accounts l ON l.id = a.owner_id WHERE a.owner_id = ?`,
      )
      .get(ownerId) as { email: string | null; last_seen: string; created_at: string | null; behind: number } | undefined;
    if (was && (email === undefined || email === was.email)) {
      const neverUsed = was.created_at !== null && !(Date.parse(was.last_seen) - Date.parse(was.created_at) > FIRST_USE_MS);
      if (neverUsed || was.behind || useIsDue(was.last_seen, now)) {
        noteUse(this.db, () => { this.db.prepare(`UPDATE accounts SET last_seen = ? WHERE owner_id = ?`).run(new Date(now).toISOString(), ownerId); });
      }
      return;
    }
    this.db
      .prepare(
        `INSERT INTO accounts (owner_id, email, last_seen) VALUES (?, ?, ?)
         ON CONFLICT(owner_id) DO UPDATE SET
           email = COALESCE(excluded.email, accounts.email),
           last_seen = excluded.last_seen`,
      )
      .run(ownerId, email ?? null, new Date(now).toISOString());
  }

  /** Known accounts other than `exceptOwner` — the recipient picker for a share. */
  listAccounts(exceptOwner?: string): Array<{ ownerId: string; email?: string }> {
    return (
      this.db
        .prepare(`SELECT owner_id, email FROM accounts WHERE email IS NOT NULL AND owner_id LIKE 'user-%' ORDER BY email`)
        .all() as Array<{ owner_id: string; email: string | null }>
    )
      .filter((r) => r.owner_id !== exceptOwner)
      .map((r) => ({ ownerId: r.owner_id, email: r.email ?? undefined }));
  }

  /**
   * The accounts one person already has a reason to know: whoever they have
   * sent an agent to or received one from, plus any owners named in `also`
   * (the machine's owner). A member listing every signed-in address was an
   * enumeration of the household (review, 2026-09-29).
   */
  listRelatedAccounts(ownerId: string, also: string[] = []): Array<{ ownerId: string; email?: string }> {
    const partners = this.db
      .prepare(
        `SELECT to_owner AS o FROM agent_shares WHERE from_owner = ? AND to_owner IS NOT NULL
         UNION SELECT from_owner AS o FROM agent_shares WHERE to_owner = ?`,
      )
      .all(ownerId, ownerId) as Array<{ o: string }>;
    const wanted = new Set([...partners.map((r) => r.o), ...also]);
    wanted.delete(ownerId);
    return this.listAccounts(ownerId).filter((a) => wanted.has(a.ownerId));
  }

  /** Resolve a private bearer and its authority together, and note this use once that is due (lastUse.ts). */
  resolveCliToken(token: string): { owner: string; scope: string | null } | undefined {
    const now = Date.now();
    const row = this.db
      .prepare(
        // agent_id IS NULL: an agent-scoped A2A call token must NOT authenticate
        // as a full owner bearer — it only works on the A2A /message endpoint.
        `SELECT id, owner_id, scope, last_used_at FROM cli_tokens
         WHERE token_hash = ? AND agent_id IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(hashToken(token), new Date(now).toISOString()) as
      | { id: string; owner_id: string; scope: string | null; last_used_at: string | null }
      | undefined;
    if (!row) return undefined;
    if (useIsDue(row.last_used_at, now)) {
      noteUse(this.db, () => { this.db.prepare(`UPDATE cli_tokens SET last_used_at = ? WHERE id = ?`).run(new Date(now).toISOString(), row.id); });
    }
    return { owner: row.owner_id, scope: row.scope };
  }

  /** Check a waiting bearer without recording a use before request admission. */
  hasPersonalCliToken(ownerId: string, token: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM cli_tokens WHERE token_hash = ? AND owner_id = ?
      AND agent_id IS NULL AND scope IS NOT 'rehost' AND (expires_at IS NULL OR expires_at > ?)`)
      .get(hashToken(token), ownerId, new Date().toISOString());
  }

  /**
   * "Sign out on every device" ends the person's own command-line sign-ins
   * too (2026-09-30): a 90-day token checks no session epoch, so it outlived
   * the sign-out it was supposed to be part of. Only full personal tokens —
   * a peer server's rehost token and the agents' call tokens are plumbing,
   * and ending them would break moves and consults, not sign anyone out.
   */
  revokePersonalCliTokens(ownerId: string): number {
    return this.db
      .prepare(`DELETE FROM cli_tokens WHERE owner_id = ? AND agent_id IS NULL AND scope IS NOT 'rehost'`)
      .run(ownerId).changes;
  }
}
