import { createCliTokens, type CliTokens } from './cliTokens.js';
import { createFamilyAccounts, type FamilyAccounts, type FamilyAccountsDeps } from './familyAccounts.js';
import { createPeople, type People, type PeopleDeps } from './people.js';
import type { Security } from './security.js';
import { createTelegramRecovery, type TelegramRecovery, type TelegramRecoveryDeps } from './telegramRecovery.js';

/**
 * Accounts (HB-0808 step 15 part B):
 * what the routes registry did for accounts, beside the sign-in itself
 * (src/api/signIn/auth.ts, src/api/signIn/accountsAuth.ts), whose own changes
 * (local accounts, second factors, the security record) are the parts of
 * signInChanges.ts, shared with the sign-in routes (HB-1621). Five parts:
 *
 *  - `family` (familyAccounts.ts): one shared password switched to an
 *    account per person, once and never back;
 *  - `recovery` (telegramRecovery.ts): "Forgot password?" by a link sent
 *    on Telegram or Discord, with its throttles;
 *  - `cliTokens` (cliTokens.ts): the command-line tokens, made, listed and
 *    revoked;
 *  - `people` (people.ts): the roster of the people on one's agents, and
 *    the accounts a share can be addressed to;
 *  - `security` (security.ts): the security record, a notice seen, and
 *    every session of one person ended (the reach routes' Security panel).
 *    The sign-in uses this same service.
 *
 * Built once per process (`registerRoutes` in src/api/routes.ts) and on the
 * shared context (`ctx.accounts`). Nothing here knows about HTTP. `stop()`
 * ends the switch's restart timer.
 */
export interface Accounts {
  family: FamilyAccounts;
  recovery: TelegramRecovery;
  cliTokens: CliTokens;
  people: People;
  security: Security;
  stop(): void;
}

/** What the service needs from the process it runs in. Functions only, so a test hands it fakes. */
export type AccountsDeps = Omit<FamilyAccountsDeps, 'store' | 'support'>
  & Omit<TelegramRecoveryDeps, 'store' | 'support'> & Omit<PeopleDeps, 'store' | 'support'> & {
    security: Security;
    store: FamilyAccountsDeps['support'] & TelegramRecoveryDeps['support'] & PeopleDeps['support']
      & Parameters<typeof createCliTokens>[0]['store'] & {
        accounts: FamilyAccountsDeps['store'] & TelegramRecoveryDeps['store'] & PeopleDeps['store'];
      };
  };

export function createAccounts(deps: AccountsDeps): Accounts {
  const accountDeps = { ...deps, store: deps.store.accounts, support: deps.store };
  const family = createFamilyAccounts(accountDeps);
  const recovery = createTelegramRecovery(accountDeps);
  const cliTokens = createCliTokens(deps);
  const people = createPeople(accountDeps);
  const { security } = deps;
  return { family, recovery, cliTokens, people, security, stop: () => family.stop() };
}
