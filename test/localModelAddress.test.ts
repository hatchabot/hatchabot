import { afterEach, expect, it, vi } from 'vitest';
import { as, makeWorld } from './support/world.js';
import { localModelUrl } from '../src/domain/sourceRules.js';
import { buildConfigCommands } from '../src/openclaw/configWriter.js';

/**
 * A local model server's address (HB-2172). Ollama prints its own as
 * http://192.168.1.50:11434 and answers a chat only under /v1. Typed so, it
 * passed the check when the source was added, and no agent on it ever answered.
 */
afterEach(() => { vi.restoreAllMocks(); });

/** Ollama's own paths: its list is under /api, its OpenAI-style chat only under /v1. */
function ollama() {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: unknown, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/api/tags') return new Response(JSON.stringify({ models: [{ name: 'llama3:latest' }] }), { status: 200 });
    if (pathname === '/v1/chat/completions' && init?.method === 'POST') return new Response('{"choices":[]}', { status: 200 });
    return new Response('404 page not found', { status: 404 });
  });
}
type World = Awaited<ReturnType<typeof makeWorld>>;
/** An agent made on the source, and what its OpenClaw gets when it asks the model: it posts to `${baseUrl}/chat/completions` (2026.9.8). */
async function chat(w: World, source: string) {
  const made = await w.f.inject({ method: 'POST', url: '/v1/agents', headers: as(), payload: { name: 'Trip Planner', hostId: 'h1', aiProfileId: source, telegram: false } });
  expect(made.statusCode, made.body).toBeLessThan(300);
  const id = made.json().id as string;
  await vi.waitFor(() => expect(w.store.getAgent(id)?.state).toBe('RUNNING'));
  const set = buildConfigCommands(w.provider.runtimes.get(w.store.getAgent(id)!.runtimeRef!)!.spec.workspace.configPatch).find((c) => c.argv[2] === 'models.providers.ollama')!;
  const conf = JSON.parse(set.argv[3]!) as { baseUrl: string; api: string };
  expect(conf.api).toBe('openai-completions');
  return (await fetch(`${conf.baseUrl}/chat/completions`, { method: 'POST' })).status;
}

it.each(['http://192.168.1.50:11434', 'http://192.168.1.50:11434/', 'http://192.168.1.50:11434/v1'])('a source added by %s answers, and is kept with /v1', async (baseUrl) => {
  const w = await makeWorld();
  ollama();
  const added = await w.f.inject({ method: 'POST', url: '/v1/ai-profiles', headers: as(), payload: { kind: 'local', name: 'Gaming PC', model: 'llama3', baseUrl } });
  expect(added.statusCode, added.body).toBe(201);
  expect(w.store.getAIProfile(added.json().id)!.baseUrl).toBe('http://192.168.1.50:11434/v1');
  expect(await chat(w, added.json().id)).toBe(200);
});

it('one an older release kept without /v1 answers from the agent\'s next build on', async () => {
  const w = await makeWorld();
  ollama();
  w.store.insertAIProfile({ id: 'old', ownerId: w.store.getAIProfile('p1')!.ownerId, name: 'Gaming PC', vendor: 'local', kind: 'local', model: 'llama3', baseUrl: 'http://192.168.1.50:11434', createdAt: '2026-10-01T00:00:00.000Z' } as never);
  expect(await chat(w, 'old')).toBe(200);
});

it('an address with a path of its own is left alone', () => {
  for (const url of ['http://192.168.1.50:8080/api/v1', 'http://192.168.1.50:11434/v1/', 'http://192.168.1.50:8080/openai', 'not an address']) expect(localModelUrl(url)).toBe(url);
});
