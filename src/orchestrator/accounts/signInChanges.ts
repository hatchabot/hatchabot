import type { Store } from '../../store/store.js';
import { createLocalAccounts, type LocalAccounts } from './localAccounts.js';
import { createSecondFactors, type SecondFactors } from './secondFactors.js';
import { createSecurity, type Security } from './security.js';

/**
 * The sign-in's changes (HB-1621): the accounts service's parts the sign-in
 * itself asks (src/api/signIn/), built where it is registered (`registerAuth`
 * in src/api/signIn/auth.ts, before the other routes and their context):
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

export function createSignIn(deps: { store: Store; warn: (detail: object, msg: string) => void }): SignIn {
  return {
    localAccounts: createLocalAccounts(deps),
    secondFactors: createSecondFactors(deps),
    security: createSecurity(deps),
  };
}
