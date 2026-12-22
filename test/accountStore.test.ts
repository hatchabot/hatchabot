import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChannelConnector } from '../src/channels/connector.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { SecretStore } from '../src/secrets/secretStore.js';
import type { AccountStore } from '../src/store/accountStore.js';
import type { Store } from '../src/store/store.js';
import type { createAccounts } from '../src/orchestrator/accounts/accounts.js';
import type { createCliTokens } from '../src/orchestrator/accounts/cliTokens.js';
import type { createFamilyAccounts } from '../src/orchestrator/accounts/familyAccounts.js';
import type { createPeople } from '../src/orchestrator/accounts/people.js';
import type { createTelegramRecovery } from '../src/orchestrator/accounts/telegramRecovery.js';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import type { createLocalAccounts } from '../src/orchestrator/accounts/localAccounts.js';
import type { createSecondFactors } from '../src/orchestrator/accounts/secondFactors.js';
import type { createSecurity } from '../src/orchestrator/accounts/security.js';
import type { createSignIn } from '../src/orchestrator/accounts/signInChanges.js';
import { fresh } from './helpers/oneAgentStore.js';

function withAccount(path?: string) {
  const store = fresh(path);
  onTestFinished(() => { store.rawDb().close(); });
  store.insertLocalAccount({
    id: 'member', username: 'member', hostOwner: false, disabled: false,
    pwHash: 'original', pwSalt: 'first', createdAt: '2026-10-01',
  });
  return store;
}

it('a failed account deletion rolls back its session epoch, factors and pending connection cleanup to a savepoint', () => {
  const store = withAccount();
  const { token } = store.createCliToken('member', 'test CLI');
  store.insertSecondFactor({ id: 'factor', kind: 'totp', ownerId: 'member', data: 'sample' });
  store.recordConnectionCleanup({
    ownerId: 'member', secretRef: 'connection/first', kind: 'google', email: 'member@example.com', clientId: null,
  });
  store.rawDb().exec(`CREATE TEMP TRIGGER keep_account BEFORE DELETE ON local_accounts
    BEGIN SELECT RAISE(ABORT, 'keep account'); END`);
  store.transact(() => {
    expect(() => store.accounts.deleteLocalAccount('member')).toThrow('keep account');
    store.setAgentHold('a1', 'docs-sync', 'owed');
  });
  expect(store.ownerForCliToken(token)).toBe('member');
  expect(store.sessionEpoch('member')).toBe(0);
  expect(store.localAccount('member')?.username).toBe('member');
  expect(store.listSecondFactors('member').map(f => f.id)).toEqual(['factor']);
  expect(store.connectionCleanupsOf('member')).toHaveLength(1);
  expect(store.agentHold('a1', 'docs-sync')).toBe('owed');
});

it('a CLI token cleanup failure rolls back the account deletion and its session epoch', () => {
  const store = withAccount();
  const epoch = store.bumpSessionEpoch('member');
  const { token } = store.createCliToken('member', 'test CLI');
  store.rawDb().exec(`CREATE TEMP TRIGGER keep_token BEFORE DELETE ON cli_tokens
    BEGIN SELECT RAISE(ABORT, 'keep token'); END`);

  expect(() => store.accounts.deleteLocalAccount('member')).toThrow('keep token');
  expect(store.localAccount('member')?.username).toBe('member');
  expect(store.sessionEpoch('member')).toBe(epoch);
  expect(store.ownerForCliToken(token)).toBe('member');
});

it('recovery spends the checked code synchronously and shares rollback with another feature', () => {
  const store = withAccount();
  const recover = () => store.accounts.recoverLocalAccount('member', 'original recovery',
    { hash: 'changed', salt: 'next' }, { hash: 'next recovery', salt: 'next' });
  store.setLocalAccountRecovery('member', 'original recovery', 'first');
  expect(() => store.transact(() => {
    expect(recover()).toBe(true);
    expect(recover()).toBe(false);
    expect(store.localAccount('member')?.pwHash).toBe('changed');
    store.setAgentHold('a1', 'docs-sync', 'owed');
    throw new Error('cancel both');
  })).toThrow('cancel both');
  expect(store.agentHold('a1', 'docs-sync')).toBeUndefined();
  expect(store.localAccount('member')?.pwHash).toBe('original');
  expect(recover()).toBe(true);
  expect(recover()).toBe(false);
});

it('recovery preserves the original password and a code rotated just before its first write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-account-race-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'account.sqlite');
  const store = withAccount(path);
  store.setLocalAccountRecovery('member', 'checked', 'first');
  const other = new Database(path);
  onTestFinished(() => { other.close(); });

  // Rotate only the code and only once, even if recovery issues several writes.
  const rotateCode = vi.fn().mockImplementationOnce(() => {
    other.prepare(`UPDATE local_accounts SET recovery_hash = ?, recovery_salt = ? WHERE id = ?`)
      .run('new code', 'new code salt', 'member');
  });
  const db = store.rawDb();
  const prepare = db.prepare.bind(db);
  const hook = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    const statement = prepare(sql);
    if (!statement.readonly) {
      const run = statement.run.bind(statement);
      vi.spyOn(statement, 'run').mockImplementationOnce((...args) => {
        rotateCode();
        return run(...args);
      });
    }
    return statement;
  });
  try {
    expect(store.accounts.recoverLocalAccount('member', 'checked',
      { hash: 'stale password', salt: 'stale salt' }, { hash: 'stale code', salt: 'stale salt' })).toBe(false);
  } finally { hook.mockRestore(); }
  expect(store.localAccount('member')).toMatchObject({
    pwHash: 'original', pwSalt: 'first', recoveryHash: 'new code', recoverySalt: 'new code salt',
  });
});

type Local = Pick<AccountStore, 'countLocalAccounts' | 'insertLocalAccount' | 'recordAccount' | 'setLocalAccountRecovery'
  | 'setLocalAccountClaim' | 'claimLocalAccount' | 'recoverLocalAccount' | 'setLocalAccountPassword' | 'deleteLocalAccount'>;
type Factors = Pick<AccountStore, 'listSecondFactors' | 'secondFactorGeneration' | 'insertSecondFactor' | 'deleteSecondFactor'
  | 'deleteSecondFactors' | 'confirmSecondFactor' | 'advanceTotpStep' | 'touchPasskey' | 'spendBackupCode' | 'replaceBackupCodes'>;
type Security = Pick<AccountStore, 'recordSecurity' | 'markSecurityNoticeSeen' | 'bumpSessionEpoch'
  | 'revokePersonalCliTokens' | 'forgetDevices' | 'spendSigninNonce'>;
type LocalSupport = Pick<Store, 'adoption' | 'transact' | 'adoptLocalOwnerData' | 'listCliTokens' | 'revokeCliToken'>;
type LocalWarn = (detail: object, msg: string) => void;

it('the sign-in builder and services receive exactly their account operations and supporting dependencies', () => {
  expectTypeOf<Parameters<typeof createLocalAccounts>[0]>().toEqualTypeOf<{ store: Local; support: LocalSupport; warn: LocalWarn }>();
  expectTypeOf<Parameters<typeof createSecondFactors>[0]>().toEqualTypeOf<{ store: Factors; transact: Store['transact'] }>();
  expectTypeOf<Parameters<typeof createSecurity>[0]>().toEqualTypeOf<{ store: Security }>();
  expectTypeOf<Parameters<typeof createSignIn>[0]>().toEqualTypeOf<{
    store?: LocalSupport & { accounts: Local & Factors & Security }; warn: LocalWarn;
  }>();
});

type Family = Pick<AccountStore, 'assertAccountsModeSupported' | 'listLocalAccounts' | 'countLocalAccounts' | 'deleteLocalAccount'
  | 'insertLocalAccount' | 'recordAccount' | 'setLocalAccountRecovery'>;
type FamilySupport = Pick<Store, 'adoption' | 'localAccountNeverUsed' | 'transact' | 'adoptLocalOwnerData'>;
type Recovery = Pick<AccountStore, 'localAccountByUsername' | 'setLocalAccountClaim'>;
type RecoverySupport = { adoptionRecovery: Pick<Store['adoptionRecovery'], 'confirm' | 'pending' | 'forDelivery'> } & Pick<Store, 'knownChannelUserId' | 'identityOfUserAnywhere' | 'machineOwners' | 'isMachineOwner'
  | 'listAllActiveAgents' | 'listAllowedChannelUserIds' | 'getChannelForAgent'>;
type Directory = Pick<AccountStore, 'listAccounts' | 'listRelatedAccounts'>;
type Roster = Pick<Store, 'listAllActiveAgents' | 'listMemberships' | 'machineOwners'>;
type Cli = Pick<Store, 'listCliTokens' | 'createCliToken' | 'revokeCliToken'>;
type FamilyCallbacks = {
  authMode: () => 'password' | 'accounts' | 'identity' | undefined;
  envPath: () => string;
  hashPassword: (password: string) => Promise<{ hash: string; salt: string }>;
  newRecoveryCode: () => string;
  normalizeRecoveryCode: (code: string) => string;
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  warn: (detail: Record<string, unknown>, msg: string) => void;
  supervised: () => boolean;
  restartOn: () => boolean;
  exit: () => void;
};
type RecoveryCallbacks = {
  secrets: Pick<SecretStore, 'get'>;
  appUrlFor: () => string | undefined;
  linkUrlFor: () => string | undefined;
  connectorFor: (kind: string) => ChannelConnector | undefined;
  telegramFetch: () => typeof fetch;
  warn: (detail: Record<string, unknown>, msg: string) => void;
  sendWithinMs?: number;
};
type Provider = { providerFor: (hostId: string) => RuntimeProvider };
type Shape<T> = { [K in keyof T]: T[K] };

it('the accounts builder wires feature storage separately from its services’ cross-feature operations', () => {
  expectTypeOf<Parameters<typeof createFamilyAccounts>[0]>().toEqualTypeOf<Shape<FamilyCallbacks & { store: Family; support: FamilySupport }>>();
  expectTypeOf<Parameters<typeof createTelegramRecovery>[0]>().toEqualTypeOf<Shape<RecoveryCallbacks & { store: Recovery; support: RecoverySupport }>>();
  expectTypeOf<Parameters<typeof createPeople>[0]>().toEqualTypeOf<Shape<Provider & { store: Directory; support: Roster }>>();
  expectTypeOf<Parameters<typeof createCliTokens>[0]>().toEqualTypeOf<{ store: Cli }>();
  type Builder = FamilyCallbacks & RecoveryCallbacks & Provider & {
    store: FamilySupport & RecoverySupport & Roster & Cli & { accounts: Family & Recovery & Directory };
    security: ReturnType<typeof createSecurity>;
  };
  expectTypeOf<Shape<Parameters<typeof createAccounts>[0]>>().toEqualTypeOf<Shape<Builder>>();
});

it('every account store operation serves an account service or sign-in admission', () => {
  type Admission = Pick<AccountStore, 'hasPersonalCliToken' | 'resolveCliToken' | 'liveTypedNameLocks' | 'nameLockUntil'>;
  type Used = keyof Local | keyof Factors | keyof Security | keyof Family | keyof Recovery | keyof Directory | keyof Admission;
  expectTypeOf<keyof AccountStore>().toEqualTypeOf<Used>();
});
