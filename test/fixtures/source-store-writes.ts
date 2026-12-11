import type { SourceChangesDeps } from '../../src/orchestrator/sources/sourceChanges.js';

export function save(s: SourceChangesDeps['store'], id: string) {
  s.aiSources.setAIProfileShared(id, true);
}

type SourceSettings = SourceChangesDeps['store']['aiSources'];
export function saveMenu(settings: SourceSettings, id: string) {
  settings.setAIProfileModels(id, []);
}

export function unrelated(s: { aiSources: { setAIProfileShared(id: string, value: boolean): void } }, id: string) {
  s.aiSources.setAIProfileShared(id, true);
}
