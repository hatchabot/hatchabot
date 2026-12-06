import { cachedReads } from '../../util/queues.js';

/**
 * Which local models are resident right now, per model server: the agent
 * list's `modelWarm` (lifecycle/agentList.ts). A cold model means the next
 * message stalls ~10s while tens of GB load — worth showing rather than
 * letting the owner wonder whether the agent is broken.
 *
 * Kept per base address (`warmCache`, a cache: a `cachedReads`): two local
 * sources point at different model servers, so a single global cache
 * reported the FIRST server's warm set for the second agent's card for up to
 * 15s. An answer is kept for 15 seconds from when it came, and the question
 * under way is kept too: the list builds every tile at once, and each asked
 * the same server before any answer had come, one `/api/ps` per agent on
 * every refresh (HB-1102). Never rejects: a server that does not answer has
 * nothing warm, and that is kept as any answer is.
 */
export const WARM_FOR_MS = 15_000;

/**
 * Whether the names a local model server gives (its model list, or `/api/ps`)
 * hold `model`, as Ollama reads a name: one with no tag is its `:latest`
 * (listed `llama3:latest`, served for `llama3`); another tag is another model.
 * Read exactly, a source naming none was refused (HB-1339) and its tile always
 * read cold.
 */
export function localModelListed(names: readonly string[], model: string): boolean {
  return names.includes(model) || (!model.slice(model.lastIndexOf('/') + 1).includes(':') && names.includes(`${model}:latest`));
}

export interface WarmModelsDeps {
  /** The request (tests hand a fake). */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export function createWarmLocalModels(deps: WarmModelsDeps = {}): (baseUrl: string) => Promise<string[]> {
  const ask = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const warmCache = cachedReads<string[]>({ keepMs: WARM_FOR_MS, from: 'answer' });
  const read = async (baseUrl: string): Promise<string[]> => {
    try {
      const root = baseUrl.replace(/\/v1\/?$/, '');
      const res = await ask(`${root}/api/ps`, { signal: AbortSignal.timeout(2000) });
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      return (data.models ?? []).map((m) => m.name ?? '').filter(Boolean);
    } catch {
      return [];
    }
  };
  return (baseUrl) => warmCache.get(baseUrl, () => read(baseUrl));
}
