import { randomUUID } from 'node:crypto';
import type { AIProfile } from '../../domain/types.js';
import type { Store } from '../../store/store.js';
import { snapshotModels } from '../usage/modelLedger.js';
import type { Ledger } from './aiSources.js';

/**
 * An AI source's own changes (HB-1621): a source added with its key, its
 * settings changed (its default model and menu, shared, the management
 * assistant's source, the household default), moved in the order, and
 * deleted with its key. The routes (src/api/usage/aiSourceRoutes.ts) ask who
 * may, check the body and the key, and word the answer; each change is an
 * operation here.
 *
 * Built beside the AI sources service (`registerRoutes` in
 * src/api/routes.ts) and on the shared context as `ctx.sources.changes`. No
 * state, no timer. A model change goes in the ledger through a function the
 * route hands in, as `applyDefaultModel` does.
 */
export interface SourceChanges {
  /**
   * A new source of `ownerId`'s: its key, when it has one (an API key, a
   * setup token), stored under the source's own name first, then its row.
   * The source as stored, its key's name with it (never the key).
   */
  add(ownerId: string, s: NewSource, key: string | undefined): Promise<AIProfile>;
  /**
   * What PATCH /v1/ai-profiles/:id changes, each part only when it is given,
   * in this order: the default model and the switchable list (every agent
   * that follows the source, any account's, in the ledger as
   * 'source-default'), shared, the management assistant's source (single
   * select: on moves it here; off only takes it off this one), the
   * household default (the same). A new model or list drops the pins of
   * `ownerId`'s agents that it no longer offers, and a new list is pushed to
   * the agents' runtimes off the request. The source as it is now.
   */
  edit(profile: AIProfile, change: SourceEdit, ownerId: string, ledger: Ledger): AIProfile;
  /** One place up or down in `ownerId`'s order (a source shared by someone else is moved past, never moved): whether it moved, and the order now. */
  move(ownerId: string, id: string, dir: 'up' | 'down'): { moved: boolean; profiles: string[] };
  /**
   * The source deleted, then its key. The row goes in the same tick as the
   * call (before anything is awaited), so a caller that checked "in use" and
   * the holds in that tick deletes nothing a switch has taken since (HB-0570).
   */
  remove(profile: AIProfile): Promise<void>;
}

/** What a new source is, as its route worked it out. */
export interface NewSource {
  name: string;
  vendor: AIProfile['vendor'];
  kind: AIProfile['kind'];
  model: string;
  models?: string[];
  baseUrl?: string;
}

/** What an edit may change; each left out stays as it is. */
export interface SourceEdit {
  model?: string;
  models?: string[];
  shared?: boolean;
  mgmtLlm?: boolean;
  defaultSource?: boolean;
}

export interface SourceChangesDeps {
  store: Store;
  /** The secret store, for a source's key: kept under `ai-profile/<id>`, and deleted with the source. */
  keys: { put(ref: string, value: string): Promise<void>; delete(ref: string): Promise<void> };
  /** A source's menu to the agents on it now, where their runtime runs the model the source gives them (HB-0668). */
  pushModelList: (profileId: string) => Promise<void>;
}

export function createSourceChanges(deps: SourceChangesDeps): SourceChanges {
  const { store, keys } = deps;
  return {
    add: async (ownerId, s, key) => {
      const id = randomUUID();
      const secretRef = key !== undefined ? `ai-profile/${id}` : undefined;
      if (secretRef) await keys.put(secretRef, key!);
      const profile: AIProfile = {
        id,
        ownerId,
        name: s.name,
        vendor: s.vendor,
        kind: s.kind,
        model: s.model,
        models: s.models,
        baseUrl: s.baseUrl,
        secretRef,
        createdAt: new Date().toISOString(),
      };
      store.insertAIProfile(profile);
      return profile;
    },
    edit: (profile, change, ownerId, ledger) => {
      // `models` given (an empty list included) replaces the list.
      const modelsSent = change.models !== undefined;
      // A new default (or a menu that drops a pin) moves every agent that
      // follows it, any account's: each such change goes in the ledger.
      const followers = (change.model !== undefined || modelsSent)
        ? snapshotModels(store, store.listAllActiveAgents().filter((a) => a.aiProfileId === profile.id).map((a) => a.id)) : undefined;
      if (change.model !== undefined) store.setAIProfileModel(profile.id, change.model);
      if (modelsSent) store.setAIProfileModels(profile.id, change.models);
      if (followers) ledger('source-default', followers);
      if (change.shared !== undefined) store.setAIProfileShared(profile.id, change.shared);
      if (change.mgmtLlm !== undefined) {
        if (change.mgmtLlm) store.setAIProfileMgmtLlm(ownerId, profile.id);
        else if (profile.mgmtLlm) store.setAIProfileMgmtLlm(ownerId, null);
      }
      if (change.defaultSource !== undefined) {
        if (change.defaultSource) store.setAIProfileDefault(profile.id);
        else if (profile.defaultSource) store.setAIProfileDefault(null);
      }
      // Editing the model or its switchable list can orphan a per-agent pin.
      // effectiveModel already refuses to run a stale pin; also clear it from
      // stored state so the app doesn't misreport what an agent runs.
      if (change.model !== undefined || modelsSent) {
        const fresh = store.getAIProfile(profile.id)!;
        // Owner-scoped: on a SHARED profile another account's pin may be
        // perfectly valid for them, and clearing it silently moved their agent
        // onto our new default at its next rebuild.
        store.clearStaleAgentModels(fresh.id, [fresh.model, ...(fresh.models ?? [])], ownerId);
      }
      // Off the request: one config write per agent, one agent at a time.
      if (modelsSent) void deps.pushModelList(profile.id).catch(() => undefined);
      return store.getAIProfile(profile.id)!;
    },
    move: (ownerId, id, dir) => {
      const moved = store.moveAIProfile(ownerId, id, dir);
      return { moved, profiles: store.listAIProfiles(ownerId).map((p) => p.id) };
    },
    remove: async (profile) => {
      store.deleteAIProfile(profile.id);
      if (profile.secretRef) await keys.delete(profile.secretRef).catch(() => {});
    },
  };
}
