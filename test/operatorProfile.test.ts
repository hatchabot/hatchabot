import { describe, expect, it } from 'vitest';
import { testWorld } from './helpers/testWorld.js';
import { operatorSection, OPERATOR_HEADING } from '../src/openclaw/workspace.js';

const OWNER = 'user-o';
const H = { 'x-hatchabot-owner': OWNER };

describe('operatorSection (managed AGENTS.md block)', () => {
  it('renders the content and strips markdown headings (so they cannot end the section)', () => {
    const s = operatorSection('I am Chris.\n## Secret plans\nMove to Mexico');
    expect(s.startsWith(OPERATOR_HEADING)).toBe(true);
    expect(s).toContain('I am Chris.');
    expect(s).toContain('Secret plans'); // heading text kept
    expect(s).not.toContain('## Secret plans'); // but the heading marker stripped
  });
  it('neutralises fence delimiters so an unbalanced \`\`\` cannot swallow later managed sections', () => {
    const s = operatorSection('code:\n```\nnot closed');
    expect(s).not.toMatch(/^\s*```/m); // no line starts a fence any more
    expect(s).toContain('not closed');
  });
  it('shows a "not set" placeholder when empty', () => {
    expect(operatorSection('   ')).toContain('Not set');
  });
});

describe('operator-profile endpoint', () => {
  async function world() {
    const { store, provider, f, register } = testWorld();
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } as any }, env: {} });
    await provider.start(runtimeRef);
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as any });
    return { store, f };
  }

  it('stores the content and reports pushing it to running agents', async () => {
    const { store, f } = await world();
    const put = await f.inject({ method: 'PUT', url: '/v1/operator-profile', headers: H, payload: { content: 'I am Chris, Toronto, 3 kids.' } });
    expect(put.statusCode).toBe(202); // fan-out runs in the background now
    expect(put.json()).toMatchObject({ pushing: 1 });
    expect(store.getOperatorProfile(OWNER)).toBe('I am Chris, Toronto, 3 kids.');
    const get = await f.inject({ method: 'GET', url: '/v1/operator-profile', headers: H });
    expect(get.json().content).toBe('I am Chris, Toronto, 3 kids.');
  });

  // HB-2208: the page sends the revision of the text the new one was written from (web/app/settings.js `saveOperator`).
  it('a save goes only over the text it was written from: changed since, nothing is saved or pushed', async () => {
    const { store, f } = await world();
    const read = async () => (await f.inject({ method: 'GET', url: '/v1/operator-profile', headers: H })).json() as { content: string; revision: string | null };
    const put = async (payload: object) => { const r = await f.inject({ method: 'PUT', url: '/v1/operator-profile', headers: H, payload }); return { status: r.statusCode, ...r.json() }; };
    const changed = { status: 409, code: 'changed', error: '“About you” changed after you opened it (on another page), so nothing was saved.' };
    const none = await read();
    expect(none).toEqual({ content: '', revision: null });
    // Both pages opened with nothing there: the phone saves first.
    const first = await put({ content: 'Lives in Lisbon.', expectedRevision: none.revision });
    expect(first).toEqual({ status: 202, content: 'Lives in Lisbon.', revision: expect.stringMatching(/^[0-9a-f]{64}$/), pushing: 1 });
    expect(await read()).toEqual({ content: 'Lives in Lisbon.', revision: first.revision });
    const owed = store.agentHold('a1', 'docs-sync');
    expect(await put({ content: 'Two kids.', expectedRevision: none.revision })).toEqual(changed);
    expect([(await read()).content, store.agentHold('a1', 'docs-sync')]).toEqual(['Lives in Lisbon.', owed]);
    // Over the one that was read, and Save pressed again because its answer was lost: its own text is there, so it is saved.
    const second = { content: 'Lives in Lisbon.\nTwo kids.', expectedRevision: first.revision };
    expect([(await put(second)).status, (await put(second)).status]).toEqual([202, 202]);
    // Cleared on the phone since, it is none again; and "Save over it" sends the text alone, as an older page does.
    expect((await put({ content: '', expectedRevision: (await read()).revision })).revision).toBeNull();
    expect(await put({ ...second, content: 'Mine.' })).toEqual(changed);
    expect(await put({ content: 'Mine.' })).toMatchObject({ status: 202, content: 'Mine.' });
    expect(await put({ content: 'Not this.', expectedRevision: 'latest' })).toEqual({ status: 400, error: expect.stringContaining('That is not a revision this text was read with.') });
    expect((await read()).content).toBe('Mine.');
  });

  it('is private per owner', async () => {
    const { store, f } = await world();
    await f.inject({ method: 'PUT', url: '/v1/operator-profile', headers: H, payload: { content: 'mine' } });
    const other = await f.inject({ method: 'GET', url: '/v1/operator-profile', headers: { 'x-hatchabot-owner': 'user-other' } });
    expect(other.json().content).toBe(''); // not shared
    expect(store.getOperatorProfile('user-other')).toBe('');
  });
});
