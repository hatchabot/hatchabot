import { createLocalAccounts, type LocalAccounts } from './localAccounts.js';
import { createSecondFactors, type SecondFactors } from './secondFactors.js';
import { createSecurity, type Security } from './security.js';

/**
 * The sign-in's changes (HB-1621): the accounts service's parts the sign-in
 * itself asks (src/api/signIn/), built in the first phase of route composition
 * (registerInstallSignIn in src/api/routes.ts):
 *
 *  - `localAccounts` (localAccounts.ts): accounts mode's accounts, their
 *    passwords, claim links and recovery codes;
 *  - `secondFactors` (secondFactors.ts): passkeys, the authenticator app,
 *    backup codes, and the passkey ceremonies under way;
 *  - `security` (security.ts): the security record, and every session of
 *    one person ended.
 *
 * The routes ask who may, check what they are given and word the answer;
 * each change is an operation here. It owns the passkey ceremonies; no timer.
 */
export interface SignIn {
  localAccounts: LocalAccounts;
  secondFactors: SecondFactors;
  security: Security;
}

type LocalDeps = Parameters<typeof createLocalAccounts>[0];
type SignInStorage = LocalDeps['support'] & {
  accounts: LocalDeps['store'] & Parameters<typeof createSecondFactors>[0]['store'] & Parameters<typeof createSecurity>[0]['store'];
};

export function createSignIn({ store, warn }: { store?: SignInStorage; warn: LocalDeps['warn'] }): SignIn | undefined {
  if (!store) return undefined;
  return {
    localAccounts: createLocalAccounts({ store: store.accounts, support: store, warn }),
    secondFactors: createSecondFactors({ store: store.accounts, transact: fn => store.transact(fn) }),
    security: createSecurity({ store: store.accounts }),
  };
}
