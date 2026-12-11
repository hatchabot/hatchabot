import { randomBytes, randomUUID } from 'node:crypto';
import type { AccountStore, SecondFactorRow } from '../../store/accountStore.js';
import type { Store } from '../../store/store.js';

/**
 * Second factors (docs/public-access.md, safeguard b; HB-1621): what changes
 * a person's passkeys, authenticator app and backup codes, and the passkey
 * ceremonies under way. The routes (src/api/signIn/secondFactor.ts) ask who
 * may, check the proof, the codes and the passkeys' signatures, and word the
 * answer; each change of a person's factors is an operation here.
 *
 * Built once by `createSignIn` (signInChanges.ts) for the sign-in routes. It owns the ceremonies under way
 * (`challenges`); no timer. Nothing here knows about HTTP.
 */
export interface SecondFactors {
  /** Their confirmed passkeys and authenticator apps: not an app still being set up, nor the backup codes, which stand in for one. */
  real(ownerId: string): SecondFactorRow[];
  /** Their backup codes not yet used. */
  backupLeft(ownerId: string): number;
  /**
   * A new passkey ceremony's challenge (`get`: signing in, `create`: adding
   * one), remembered with their factor generation: a reset or a removed
   * factor voids it (C074). A few may be pending of each kind (a tab each);
   * the oldest makes way.
   */
  issue(kind: 'get' | 'create', ownerId: string): string;
  /**
   * One use: the ceremony `sent` names (the challenge the browser's signed
   * client data carries back, webauthn.ts clientDataChallenge) is taken out
   * whether or not what follows succeeds. The challenge, while it is still
   * good; undefined when it is unknown, expired or voided.
   */
  take(kind: 'get' | 'create', ownerId: string, sent: string | undefined): string | undefined;
  /**
   * Their factors were reset or one removed: nothing begun before goes on (the
   * generation also says so). That includes an authenticator app shown but not
   * yet confirmed: it was allowed on the proof given before the change (HB-0297).
   */
  forgetCeremonies(ownerId: string): void;
  /**
   * Start adding an authenticator app: an app shown before and never
   * confirmed goes, and this one is kept, unconfirmed, with its sealed key.
   * Its id.
   */
  startApp(ownerId: string, sealedKey: string): string;
  /**
   * The app started is confirmed with the code it showed, at `step`: one app
   * at a time, so the new one replaces the old. In one transaction: a write
   * that failed after the old app was deleted left the new one unconfirmed
   * and the person with no app at all (HB-1089). `replaced` is called in it
   * when an old app went, before the new one is confirmed.
   */
  confirmApp(ownerId: string, id: string, step: number, replaced: () => void): void;
  /** An app's code used at `step`, claimed in the database: false when it (or a later one) was used already, even at once. */
  useAppStep(id: string, step: number): boolean;
  /** A passkey that answered: its signature count kept, and when it was used. */
  passkeyUsed(id: string, signCount: number): void;
  /** A backup code spent by the request that uses it: false when there is no such code of theirs left. */
  spendBackupCode(ownerId: string, hash: string): boolean;
  /**
   * New backup codes, by their hashes, in place of the old, in one
   * transaction: a failure part-way used to leave the saved codes deleted and
   * only some of the new ones stored (B094).
   */
  replaceBackupCodes(ownerId: string, hashes: string[]): void;
  /** A passkey added, as its registration was verified. */
  addPasskey(p: { ownerId: string; label: string; credentialId: string; rpId: string; data: string; signCount: number }): void;
  /** One factor of theirs removed; their backup codes go with the last. */
  remove(ownerId: string, id: string): void;
  /** Every factor of theirs removed, backup codes included (a lost phone): how many. */
  reset(ownerId: string): number;
}

const CHALLENGE_TTL_MS = 5 * 60_000;
/** Passkey ceremonies one person may have pending of each kind (a tab each); the oldest makes way. */
const PENDING_CEREMONIES = 5;

type SecondFactorStore = Pick<AccountStore,
  'listSecondFactors' | 'secondFactorGeneration' | 'insertSecondFactor' | 'deleteSecondFactor' | 'deleteSecondFactors'
  | 'confirmSecondFactor' | 'advanceTotpStep' | 'touchPasskey' | 'spendBackupCode' | 'replaceBackupCodes'>;

export function createSecondFactors(deps: { store: SecondFactorStore; transact: Store['transact'] }): SecondFactors {
  const { store } = deps;
  /**
   * Pending passkey ceremonies, per person and kind, keyed by the challenge
   * itself: the browser's signed client data carries it back, so it names
   * the ceremony an answer belongs to. One slot per person let a second tab
   * overwrite the first tab's challenge (A083). Each remembers the person's
   * factor generation when issued: a reset or a removed factor voids it, so
   * an enrolment started before a reset cannot finish after it (C074).
   */
  const challenges = new Map<string, Map<string, { exp: number; gen: number }>>();
  const real = (ownerId: string): SecondFactorRow[] => store.listSecondFactors(ownerId).filter((f) => f.kind !== 'backup');
  return {
    real,
    backupLeft: (ownerId) => store.listSecondFactors(ownerId, { kind: 'backup' }).length,
    issue: (kind, ownerId) => {
      const challenge = randomBytes(32).toString('base64url');
      const key = `${kind}:${ownerId}`;
      const mine = challenges.get(key) ?? new Map<string, { exp: number; gen: number }>();
      for (const [c, v] of mine) if (Date.now() > v.exp) mine.delete(c);
      while (mine.size >= PENDING_CEREMONIES) mine.delete(mine.keys().next().value!);
      mine.set(challenge, { exp: Date.now() + CHALLENGE_TTL_MS, gen: store.secondFactorGeneration(ownerId) });
      challenges.set(key, mine);
      if (challenges.size > 2000) {
        for (const [k, m] of challenges) {
          for (const [c, v] of m) if (Date.now() > v.exp) m.delete(c);
          if (!m.size) challenges.delete(k);
        }
      }
      return challenge;
    },
    take: (kind, ownerId, sent) => {
      const key = `${kind}:${ownerId}`;
      const mine = challenges.get(key);
      const c = sent ? mine?.get(sent) : undefined;
      if (sent) mine?.delete(sent);
      if (mine && !mine.size) challenges.delete(key);
      return c && Date.now() <= c.exp && c.gen === store.secondFactorGeneration(ownerId) ? sent : undefined;
    },
    forgetCeremonies: (ownerId) => {
      challenges.delete(`get:${ownerId}`);
      challenges.delete(`create:${ownerId}`);
      store.deleteSecondFactors(ownerId, 'totp', { unconfirmedOnly: true });
    },
    startApp: (ownerId, sealedKey) => {
      store.deleteSecondFactors(ownerId, 'totp', { unconfirmedOnly: true });
      const id = `sf-${randomUUID()}`;
      store.insertSecondFactor({ id, ownerId, kind: 'totp', label: 'Authenticator app', data: sealedKey, confirmed: false });
      return id;
    },
    confirmApp: (ownerId, id, step, replaced) => {
      deps.transact(() => {
        let gone = 0;
        for (const old of real(ownerId).filter((f) => f.kind === 'totp')) if (store.deleteSecondFactor(ownerId, old.id)) gone++;
        if (gone) replaced();
        store.confirmSecondFactor(id);
        store.advanceTotpStep(id, step);
      });
    },
    useAppStep: (id, step) => store.advanceTotpStep(id, step),
    passkeyUsed: (id, signCount) => store.touchPasskey(id, signCount),
    spendBackupCode: (ownerId, hash) => store.spendBackupCode(ownerId, hash),
    replaceBackupCodes: (ownerId, hashes) => store.replaceBackupCodes(ownerId, hashes),
    addPasskey: (p) => store.insertSecondFactor({ id: `sf-${randomUUID()}`, ownerId: p.ownerId, kind: 'passkey', label: p.label, credentialId: p.credentialId, rpId: p.rpId, data: p.data, signCount: p.signCount }),
    remove: (ownerId, id) => {
      store.deleteSecondFactor(ownerId, id);
      if (real(ownerId).length === 0) store.deleteSecondFactors(ownerId, 'backup');
    },
    reset: (ownerId) => store.deleteSecondFactors(ownerId),
  };
}
