import { randomUUID } from 'node:crypto';
import type { AIProfile } from '../../domain/types.js';
import type { AiSourceStore } from '../../store/aiSourceStore.js';
import type { Store } from '../../store/store.js';
import { snapshotModels } from '../usage/modelLedger.js';
import { mergeModelEdit, SOURCE_MODELS_MAX, usesSource, type Ledger } from './aiSources.js';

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
   * the agents' runtimes off the request. The source as it is now. Throws
   * SourceListFull, with nothing written, when a list sent with the one it
   * was edited from would hold more than a source does once merged.
   */
  edit(profile: AIProfile, change: SourceEdit, ownerId: string, ledger: Ledger): AIProfile;
  /** One place up or down in `ownerId`'s order (a source shared by someone else is moved past, never moved): whether it moved, and the order now. */
  move(ownerId: string, id: string, dir: 'up' | 'down'): { moved: boolean; profiles: string[] };
  /**
   * Delete an unused source, then its key. Returns false if it disappeared,
   * changed owners or gained an agent after the route authorized deletion.
   */
  remove(profile: AIProfile): Promise<boolean>;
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
  /**
   * The default as the editor's row was drawn, sent with `model`: the same
   * as `model` (the editor did not change it) while the stored default has
   * moved since (another window applied one), the stored default stays,
   * and so do the agents that follow it (HB-1776). Left out, `model` is
   * written, as before.
   */
  modelWas?: string;
  models?: string[];
  /**
   * The list `models` was edited from, as the editor read it: merged three
   * ways with the list as it is now (mergeModelEdit), so a model another
   * window added or took off since stays so (HB-1763). Left out, `models`
   * replaces the list, as before.
   */
  modelsWas?: string[];
  shared?: boolean;
  mgmtLlm?: boolean;
  defaultSource?: boolean;
}

export interface SourceChangesDeps {
  store: Pick<Store, 'transact' | 'afterCommit' | 'getAgent' | 'getAIProfile' | 'listAllActiveAgents' | 'clearStaleAgentModels' | 'listAIProfiles' | 'listAllAIProfiles'>
    & { aiSources: Pick<AiSourceStore, 'insertAIProfile' | 'setAIProfileShared' | 'setAIProfileMgmtLlm'
      | 'setAIProfileDefault' | 'moveAIProfile' | 'setAIProfileModel' | 'deleteAIProfile' | 'setAIProfileModels'> };
  /** The secret store, for a source's key: kept under `ai-profile/<id>`, and deleted with the source. */
  keys: { putSync?(ref: string, value: string): void; put(ref: string, value: string): Promise<void>; delete(ref: string): Promise<void> };
  /** A source's menu to the agents on it now, where their runtime runs the model the source gives them (HB-0668). */
  pushModelList: (profileId: string) => Promise<void>;
}

/**
 * A list (from Save, ⟳ Sync models or the AI dialog's clean-up) that, merged
 * with what another window changed in it since it was read, would hold more
 * than a source does (SOURCE_MODELS_MAX): nothing is written (HB-1763). Its
 * words fit each of them.
 */
export class SourceListFull extends Error {
  readonly userMessage: string;
  constructor(readonly count: number) {
    super(`merged model list of ${count} is over ${SOURCE_MODELS_MAX}`);
    this.userMessage = `With the models added in another window since this list was opened, it would hold ${count}, more than the ${SOURCE_MODELS_MAX} a source holds: nothing was saved. Take some off and try again.`;
  }
}

export function createSourceChanges(deps: SourceChangesDeps): SourceChanges {
  const { store, keys } = deps;
  return {
    add: async (ownerId, s, key) => {
      const id = randomUUID();
      const secretRef = key !== undefined ? `ai-profile/${id}` : undefined;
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
      const insert = () => store.aiSources.insertAIProfile(profile);
      if (secretRef && key !== undefined && keys.putSync) {
        const put = keys.putSync.bind(keys);
        store.transact(() => {
          put(secretRef, key);
          insert();
        }, 'immediate');
      } else {
        if (secretRef && key !== undefined) await keys.put(secretRef, key);
        insert();
      }
      return profile;
    },
    edit: (profile, change, ownerId, ledger) => store.transact(() => {
      const stored = store.getAIProfile(profile.id);
      // The default sent as the editor's row was drawn, while another window
      // applied another since: not a change of this edit's, so the stored one
      // stays, under the write lock (HB-1776). Before, a Save of only the list
      // put the drawn default back and moved its followers back with it.
      const keptDefault = change.model !== undefined && change.modelWas !== undefined && change.model === change.modelWas
        && !!stored && stored.model !== change.modelWas ? stored.model : undefined;
      const model = keptDefault !== undefined ? undefined : change.model;
      // `models` given (an empty list included) replaces the list; with the
      // list it was edited from, merged with the list as it is now, under the
      // write lock: another window's addition or removal since the editor read
      // it stays (HB-1763). Before, Save wrote the list it opened on back over it.
      const modelsSent = change.models !== undefined;
      let models = change.models;
      if (models !== undefined && change.modelsWas) {
        const merged = mergeModelEdit(models, change.modelsWas, stored?.models ?? []);
        // The default sent in the list stays in it, whatever another window
        // took off; so does the default kept, whatever this edit took off.
        const dflt = model ?? keptDefault;
        const stays = dflt !== undefined && (model === undefined || models.includes(model)) && !merged.includes(dflt);
        models = stays ? [dflt, ...merged] : merged;
        if (models.length > SOURCE_MODELS_MAX) throw new SourceListFull(models.length);
      }
      // A new default (or a menu that drops a pin) moves every agent that
      // follows it, any account's: each such change goes in the ledger.
      const followers = (model !== undefined || modelsSent)
        ? snapshotModels(store, store.listAllActiveAgents().filter((a) => a.aiProfileId === profile.id).map((a) => a.id)) : undefined;
      if (model !== undefined) store.aiSources.setAIProfileModel(profile.id, model);
      if (models !== undefined) store.aiSources.setAIProfileModels(profile.id, models);
      if (followers) ledger('source-default', followers);
      if (change.shared !== undefined) store.aiSources.setAIProfileShared(profile.id, change.shared);
      if (change.mgmtLlm !== undefined) store.aiSources.setAIProfileMgmtLlm(ownerId, profile.id, change.mgmtLlm);
      if (change.defaultSource !== undefined) store.aiSources.setAIProfileDefault(profile.id, change.defaultSource);
      // Editing the model or its switchable list can orphan a per-agent pin.
      // effectiveModel already refuses to run a stale pin; also clear it from
      // stored state so the app doesn't misreport what an agent runs.
      if (model !== undefined || modelsSent) {
        const fresh = store.getAIProfile(profile.id)!;
        // Owner-scoped: on a SHARED profile another account's pin may be
        // perfectly valid for them, and clearing it silently moved their agent
        // onto our new default at its next rebuild.
        store.clearStaleAgentModels(fresh.id, [fresh.model, ...(fresh.models ?? [])], ownerId);
      }
      // Off the request: one config write per agent, one agent at a time.
      if (modelsSent) store.afterCommit(() => { void deps.pushModelList(profile.id).catch(() => undefined); });
      return store.getAIProfile(profile.id)!;
    }, 'immediate'),
    move: (ownerId, id, dir) => {
      const moved = store.aiSources.moveAIProfile(ownerId, id, dir);
      return { moved, profiles: store.listAIProfiles(ownerId).map((p) => p.id) };
    },
    remove: async (profile) => {
      let cleanup: Promise<void> | undefined;
      const removed = store.transact(() => {
        if (store.listAllActiveAgents().some(agent => usesSource(agent, profile.id))) return false;
        const current = store.getAIProfile(profile.id);
        if (!current || current.ownerId !== profile.ownerId) return false;
        const ref = current.secretRef;
        store.aiSources.deleteAIProfile(profile.id);
        if (ref) store.afterCommit(() => {
          // A rolled-back deletion keeps its key. Older profiles can share a reference.
          store.transact(() => {
            if (!store.listAllAIProfiles().some(p => p.secretRef === ref)) {
              cleanup = keys.delete(ref).catch(() => {}); // the boot sweep retries local keys
            }
          }, 'immediate');
        });
        return true;
      }, 'immediate');
      await cleanup;
      return removed;
    },
  };
}
