import type { Store } from '../../store/store.js';

/**
 * The security record and what ends a sign-in (docs/public-access.md;
 * HB-1621): an event on the record the machine's owner reads (Settings →
 * Security), a notice marked seen, every session of one person ended, and a
 * sign-in link spent. The routes (src/api/signIn/, src/api/machine/reachRoutes.ts)
 * ask who may and word the answer; each of these changes is an operation here.
 *
 * No state and no timer: built by the sign-in (`registerAuth`,
 * src/api/signIn/auth.ts) for its own routes, and by `createAccounts` for the
 * rest of the app (`ctx.accounts.security`). Nothing here knows about HTTP.
 */
export interface Security {
  /**
   * An event on the security record: what happened (`kind`), whose it is,
   * and its detail. Throws as the store does: a caller whose change must not
   * be broken by its record catches it.
   */
  record(kind: string, ownerId: string | undefined, detail?: Record<string, unknown>): void;
  /** One of their notices seen: false when it is not theirs, or was seen already. */
  noticeSeen(ownerId: string, id: string): boolean;
  /**
   * Every session of this person ended, on every device: their sign-in epoch
   * moves on (a cookie signed under the old one is refused), their own
   * command-line tokens are revoked (never a peer's rehost token or an
   * agent's call token), and the browsers the public address remembers are
   * forgotten, so the next sign-in from each is announced again. With
   * `recordBy`, it goes on the record as done by that account (the machine's
   * owner signing someone out). How many command-line tokens were revoked.
   */
  endSessions(ownerId: string, opts?: { recordBy?: { by: string | undefined } }): number;
  /**
   * A sign-in link's nonce spent: true the first time, false ever after (a
   * replay), in one INSERT, so the same link opened twice at once signs in
   * once. Kept until `keepUntilMs`.
   */
  spendSigninLink(nonce: string, sub: string, keepUntilMs: number, now: number): boolean;
}

type SecurityStore = Pick<Store, 'recordSecurity' | 'markSecurityNoticeSeen' | 'bumpSessionEpoch' | 'revokePersonalCliTokens' | 'forgetDevices' | 'spendSigninNonce'>;

export function createSecurity(deps: { store: SecurityStore }): Security {
  const { store } = deps;
  return {
    record: (kind, ownerId, detail) => store.recordSecurity(kind, ownerId, detail),
    noticeSeen: (ownerId, id) => store.markSecurityNoticeSeen(ownerId, id),
    endSessions: (ownerId, opts = {}) => {
      store.bumpSessionEpoch(ownerId);
      const cliTokens = store.revokePersonalCliTokens(ownerId);
      store.forgetDevices(ownerId);
      if (opts.recordBy) store.recordSecurity('signed_out_everywhere', ownerId, { by: opts.recordBy.by });
      return cliTokens;
    },
    spendSigninLink: (nonce, sub, keepUntilMs, now) => store.spendSigninNonce(nonce, sub, keepUntilMs, now),
  };
}
