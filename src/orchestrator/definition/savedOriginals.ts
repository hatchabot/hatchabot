import type { Agent } from '../../domain/types.js';
import { templateFileHashes } from '../../domain/templateParams.js';
import { writeOriginalsChecked } from '../../store/originalsMark.js';
import type { Store } from '../../store/store.js';
import { refused, said, type Answer } from '../consult/answers.js';
import { NOT_RECORDED_REASON, NOT_VERIFIED_REASON, originalState } from '../transfer/template.js';

type Key = 'soul' | 'agents';
const FILES: Array<[Key, 'SOUL.md' | 'AGENTS.md']> = [['soul', 'SOUL.md'], ['agents', 'AGENTS.md']];

/** One saved original as its owner's look shows it: the text whole, its sha256, and what Download and Send make of it (`originalState`). */
export interface SavedOriginal {
  name: 'SOUL.md' | 'AGENTS.md';
  key: Key;
  text: string;
  sha256: string;
  state: 'checked' | 'not-checked' | 'not-verified' | 'not-recorded';
  /** Why a share leaves it out and a look cannot change that: the export's own words. Not-verified and not-recorded only. */
  reason?: string;
}
export interface SavedOriginalsLook { originals: SavedOriginal[] }
/** What the owner vouches for: each file's sha256, as the look showed it. */
export interface OriginalsConfirm { soul?: string; agents?: string }

/**
 * Its owner's look at an agent's saved originals (HB-1948, the owner's
 * decision of 2026-12-23): the SOUL.md and AGENTS.md text setup saved, shown
 * whole, and a confirm that marks a text checked, so Download, the CLI export
 * and Send carry it. An original saved before links were checked (v2.209.0)
 * may be the text of whatever its link led to, and only a person who reads it
 * can say it is not. The routes are step-up, owner only
 * (src/api/agents/definitionRoutes.ts). No state of its own.
 */
export interface SavedOriginals {
  look(agent: Pick<Agent, 'paramFiles' | 'templateFileHashes'>): SavedOriginalsLook;
  /**
   * Marks each named text checked, in one transaction that reads the row
   * again: each must still be the text the look showed (its sha256) and the
   * one setup saved (verified), or nothing is marked (409). Only the checked
   * map is written, never the fingerprints.
   */
  confirm(agentId: string, ask: OriginalsConfirm): Answer<SavedOriginalsLook>;
}

export interface SavedOriginalsDeps {
  store: Pick<Store, 'getAgent' | 'transact' | 'rawDb'>;
}

export function createSavedOriginals(deps: SavedOriginalsDeps): SavedOriginals {
  const { store } = deps;

  const look: SavedOriginals['look'] = (agent) => ({
    originals: FILES.flatMap(([key, name]) => {
      const state = originalState(agent, key);
      const text = agent.paramFiles?.[key];
      if (!state || typeof text !== 'string') return [];
      const reason = state === 'not-verified' ? NOT_VERIFIED_REASON : state === 'not-recorded' ? NOT_RECORDED_REASON : undefined;
      return [{ name, key, text, sha256: templateFileHashes({ [key]: text })[key]!, state, ...(reason ? { reason } : {}) }];
    }),
  });

  const confirm: SavedOriginals['confirm'] = (agentId, ask) => store.transact(() => {
    // The row as it is now, not as the route read it: a Files editor save,
    // an Apply or a restore since the look changed the text it vouches for.
    const fresh = store.getAgent(agentId);
    if (!fresh) return refused(404, 'Not found');
    const named = FILES.filter(([key]) => ask[key] !== undefined);
    if (!named.length) return refused(400, 'Send { confirm: { soul or agents: the sha256 you looked at } }.');
    for (const [key, name] of named) {
      const text = fresh.paramFiles?.[key];
      if (typeof text !== 'string' || templateFileHashes({ [key]: text })[key] !== ask[key]) {
        return refused(409, `${name} changed since you looked at it: look at it again. Nothing was confirmed.`);
      }
      const state = originalState(fresh, key);
      if (state === 'not-recorded') return refused(409, `${name}: ${NOT_RECORDED_REASON}. Nothing was confirmed.`);
      if (state !== 'checked' && state !== 'not-checked') return refused(409, `${name}: ${NOT_VERIFIED_REASON}. Nothing was confirmed.`);
    }
    const checked = { ...fresh.templateFileHashes?.checked, ...Object.fromEntries(named.map(([key]) => [key, ask[key]!])) };
    if (!writeOriginalsChecked(store, agentId, checked)) return refused(409, 'Its saved instructions changed since you looked at them: look again. Nothing was confirmed.');
    return said(look(store.getAgent(agentId)!));
  }, 'immediate');

  return { look, confirm };
}
