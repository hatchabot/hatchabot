import type { OwnerAdoption } from '../../domain/localOwner.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { LocalAccount } from '../../domain/types.js';
import type { AccountStore } from '../../store/accountStore.js';
import type { Store } from '../../store/store.js';

/**
 * Accounts mode's accounts (HATCHABOT_AUTH=accounts; HB-1621): what changes a
 * local account, its password, its claim link and its recovery code. The
 * routes (src/api/signIn/accountsAuth.ts) ask who may, check the passwords
 * and codes they are given (hashing is theirs, off the event loop), and word
 * the answer; each change of an account is an operation here, in the one
 * step that a check made before it needs (a compare-and-swap, a transaction).
 *
 * Built once by `createSignIn` (signInChanges.ts) for the sign-in routes. No state and no timer. Nothing here
 * knows about HTTP.
 */
export interface LocalAccounts {
  /**
   * Account #1, the host owner, with its recovery code stored and what an
   * install in password mode owned adopted (as the first identity sign-in
   * does). "No accounts yet" is checked again, and the account made, in one
   * synchronous transaction: two requests at once both passed the route's
   * check before their hashing, and both became host owners (#7). Its id and
   * the rows it adopted; undefined when an account was there by then.
   */
  createFirst(a: { username: string; displayName?: string; pwHash: string; pwSalt: string }, recovery: { hash: string; salt: string }): Promise<{ id: string } & OwnerAdoption | undefined>;
  /**
   * An account the host owner adds: with the password given (scripted
   * setups), or none, and a claim code good 48 hours for its person to
   * choose their own. Recorded as an account (by its username when that is
   * an email). Its id, and the claim code when there is one.
   */
  add(a: { username: string; displayName?: string; password?: { hash: string; salt: string } }): { id: string; claimCode?: string };
  /**
   * A reset link for an existing account: a fresh claim code good 48 hours.
   * The current password keeps working until the link is used.
   */
  resetLink(id: string): { code: string; expiresAt: string };
  /**
   * A sign-in link's claim, for an account that has never chosen a password:
   * a fresh claim code good 15 minutes in place of the pending one, so the
   * printed link stops working the moment the signed one is used.
   */
  linkClaim(id: string): string;
  /**
   * The password chosen through a claim link: set, and the code burned, in
   * one step. A reset (the account had a password) takes its command-line
   * tokens with it.
   */
  claim(account: LocalAccount, pwHash: string, pwSalt: string): void;
  /**
   * A new recovery code's hash stored. With `ifPwHash`, only while the
   * password is still the one that was checked: false when it changed
   * meanwhile (#199).
   */
  setRecoveryCode(id: string, hash: string, salt: string, ifPwHash?: string): boolean;
  /**
   * Recovered with a code: the code spent, and the new password and the new
   * code stored, in one compare-and-swap on the code that was checked (#8),
   * then the account's command-line tokens revoked. False when the code was
   * spent meanwhile (or the account disabled).
   */
  recover(id: string, spentRecoveryHash: string, pw: { hash: string; salt: string }, recovery: { hash: string; salt: string }): boolean;
  /**
   * A new password, and the account's command-line tokens revoked. With
   * `ifPwHash` (your own change), stored only while the password proved is
   * still the account's, in one compare-and-swap: false when a reset was
   * made during the checks (#199).
   */
  setPassword(id: string, pwHash: string, pwSalt: string, ifPwHash?: string): boolean;
  /** The account removed: its sessions end and its command-line tokens are revoked with it (Store.deleteLocalAccount). */
  remove(id: string): void;
}

/** How long an unclaimed invitation, or a reset link, stays good. */
const CLAIM_TTL_MS = 48 * 60 * 60 * 1000;
/** How long the password chooser a sign-in link opens stays good. */
const LINK_CLAIM_TTL_MS = 15 * 60_000;

type LocalAccountsStore = Pick<AccountStore,
  'countLocalAccounts' | 'insertLocalAccount' | 'recordAccount' | 'setLocalAccountRecovery'
  | 'setLocalAccountClaim' | 'claimLocalAccount' | 'recoverLocalAccount' | 'setLocalAccountPassword' | 'deleteLocalAccount'>;

export function createLocalAccounts(deps: {
  store: LocalAccountsStore;
  support: Pick<Store, 'adoption' | 'transact' | 'adoptLocalOwnerData' | 'listCliTokens' | 'revokeCliToken'>;
  warn: (detail: object, msg: string) => void;
}): LocalAccounts {
  const { store, support } = deps;
  /**
   * A password changed or recovered takes the account's command-line tokens
   * with it: a 90-day token minted from a borrowed session outlived every
   * reset (night review, 2026-09-27). Agent call tokens are infrastructure
   * and stay; a peer's rehost-scoped token opens only the move routes and
   * stays too (re-pairing every peer after a password change is not wanted).
   */
  const revokeCliTokensOf = (id: string): number => {
    let n = 0;
    for (const t of support.listCliTokens(id)) {
      if (t.scope === 'rehost') continue;
      if (support.revokeCliToken(id, t.id)) n++;
    }
    return n;
  };
  /** `change` and, where it says true, those tokens revoked: both or neither, on a disk that fills between them too (HB-2167). */
  const andRevoke = (id: string, change: () => boolean): boolean => {
    let revoked = 0;
    const done = support.transact(() => {
      const revoke = change();
      if (revoke) revoked = revokeCliTokensOf(id);
      return revoke;
    });
    if (revoked) deps.warn({ account: id, revoked }, 'account.cli_tokens_revoked');
    return done;
  };
  const newCode = (): string => randomBytes(16).toString('base64url');
  return {
    createFirst: async (a, recovery) => {
      const id = `acct-${randomUUID()}`;
      return support.adoption.exclusive(() => support.transact(() => {
        if (store.countLocalAccounts() > 0) return undefined;
        store.insertLocalAccount({
          id,
          username: a.username,
          displayName: a.displayName,
          pwHash: a.pwHash,
          pwSalt: a.pwSalt,
          hostOwner: true,
          disabled: false,
          createdAt: new Date().toISOString(),
        });
        // An install that ran in password mode has rows under the local owner;
        // account #1 adopts them, exactly as the first identity sign-in does.
        const adoption = support.adoptLocalOwnerData(id);
        store.recordAccount(id, a.username.includes('@') ? a.username : undefined);
        store.setLocalAccountRecovery(id, recovery.hash, recovery.salt);
        return { id, ...adoption };
      }));
    },
    add: (a) => {
      const id = `acct-${randomUUID()}`;
      const claimCode = a.password ? undefined : newCode();
      support.transact(() => {
        store.insertLocalAccount({
          id,
          username: a.username,
          displayName: a.displayName,
          pwHash: a.password?.hash ?? '',
          pwSalt: a.password?.salt ?? '',
          hostOwner: false,
          disabled: false,
          createdAt: new Date().toISOString(),
          claimCode,
          claimExpires: claimCode ? new Date(Date.now() + CLAIM_TTL_MS).toISOString() : undefined,
        });
        store.recordAccount(id, a.username.includes('@') ? a.username : undefined);
      });
      return { id, claimCode };
    },
    resetLink: (id) => {
      const code = newCode();
      const expiresAt = new Date(Date.now() + CLAIM_TTL_MS).toISOString();
      store.setLocalAccountClaim(id, code, expiresAt);
      return { code, expiresAt };
    },
    linkClaim: (id) => {
      const code = newCode();
      store.setLocalAccountClaim(id, code, new Date(Date.now() + LINK_CLAIM_TTL_MS).toISOString());
      return code;
    },
    claim: (account, pwHash, pwSalt) => {
      andRevoke(account.id, () => {
        store.claimLocalAccount(account.id, pwHash, pwSalt);
        return account.pwHash !== ''; // a reset, not a first claim
      });
    },
    setRecoveryCode: (id, hash, salt, ifPwHash) => store.setLocalAccountRecovery(id, hash, salt, ifPwHash),
    recover: (id, spentRecoveryHash, pw, recovery) => andRevoke(id, () => store.recoverLocalAccount(id, spentRecoveryHash, pw, recovery)),
    setPassword: (id, pwHash, pwSalt, ifPwHash) => andRevoke(id, () => store.setLocalAccountPassword(id, pwHash, pwSalt, ifPwHash)),
    remove: (id) => store.deleteLocalAccount(id),
  };
}
