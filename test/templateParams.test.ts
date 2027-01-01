import { gate } from './support/patchWorld.js';
import { provisionRunning } from './helpers/provisionRunning.js';
import { describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { exportTemplate, importTemplate, parseTemplate } from '../src/orchestrator/transfer/template.js';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { testWorld } from './helpers/testWorld.js';
import { beginOperation } from '../src/orchestrator/coordination/operations.js';
import { MAX_FILE_BYTES } from '../src/orchestrator/files/snapshots.js';
import { isBusy } from '../src/orchestrator/coordination/busy.js';
import { quietOperations } from './helpers/quietOperations.js';
import { DOCS_SYNC_READ } from './helpers/agentsMdReads.js';
import { until } from './helpers/until.js';
import { templateFileHashes } from '../src/domain/templateParams.js';

/**
 * Sharing Phase 2a over HTTP: declaring setup fields on an agent, and filling
 * them on import — file path and inbox path. The core substitution rules are
 * pinned in template.test.ts; these pin the API boundary.
 */

const OWNER = 'user-owner';
const H = { 'x-hatchabot-owner': OWNER };

const TEMPLATE_PARAMETERS = [
  { key: 'style', label: 'Investment style', required: true, type: 'choice', options: ['value', 'growth'], target: 'soul' },
];
/** A template that declares these setup fields. */
const template = (parameters: unknown[]) => gzipSync(Buffer.from(JSON.stringify({
  format: 'hatchabot-template', version: 1, exportedAt: 'now',
  agent: { name: 'Stock Watcher', persona: 'p', sharedMemory: false },
  files: { 'SOUL.md': 'A {{style}} advisor.', 'AGENTS.md': '# A' },
  ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [],
  parameters,
})));
const TEMPLATE = template(TEMPLATE_PARAMETERS);

async function world(verifiedEmail?: string) {
  const { store, secrets, provider, f, register } = testWorld();
  if (verifiedEmail) f.addHook('onRequest', async req => {
    req.principal = { ownerId: OWNER, via: 'identity', email: verifiedEmail };
  });
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Mine', slug: 'mine', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
  const routes = await register({
    ...(verifiedEmail && { authMode: 'identity' as const }),
    channel: { pool: { availableCount: () => 0 }, release: async () => {} } as any,
  });
  return { store, f, provider, secrets, routes };
}

it.each(['accept', 'dismiss'] as const)('%s settles an unbound share with a Unicode case difference in the verified address', async action => {
  const { store, f, routes } = await world('person@éxample.test');
  try {
    store.insertShare({ id: 'sh-case', fromOwner: 'user-sender', toEmail: 'person@Éxample.test',
      agentName: 'Stock Watcher', blob: TEMPLATE, createdAt: 'now' });
    const res = await f.inject({ method: 'POST', url: `/v1/inbox/sh-case/${action}`, payload: { values: { style: 'growth' } } });
    expect(res.statusCode, res.body).toBe(action === 'accept' ? 201 : 200);
    expect(store.rawDb().prepare('SELECT status, to_owner FROM agent_shares WHERE id = ?').get('sh-case'))
      .toEqual({ status: action === 'accept' ? 'accepted' : 'dismissed', to_owner: OWNER });
  } finally { await routes.stop(); await f.close(); }
});

/**
 * The agent's core files as a map: a write (tmp + mv, base64) lands in it,
 * a read answers as readCoreFile's script does (exit 3 for a file that is
 * there but cannot be read; the empty-file mark for one that is empty).
 */
function fakeVolume(provider: MockProvider, files: Map<string, string>, opts: { links?: Map<string, string>; unreadable?: Set<string>; failWrite?: Set<string>; throwWrite?: Set<string>; landThenThrow?: Set<string> } = {}) {
  provider.execShell = async (_ref: string, script: string) => {
    const w = /echo "([^"]*)" \| base64 -d >&3; ours "\$T"; mv -fT -- \S+ "([^"]*)"/.exec(script);
    const name = /\/agent\/([A-Z]+\.md)/.exec(w ? w[2]! : script)?.[1];
    if (w && name) {
      if (opts.failWrite?.has(name)) return { code: 1, stdout: '', stderr: 'No space left on device' };
      if (opts.throwWrite?.has(name)) throw new Error('daemon disconnected');
      files.set(name, Buffer.from(w[1]!, 'base64').toString('utf8'));
      // The file landed (after the mv), then the call was lost: once.
      if (opts.landThenThrow?.delete(name)) throw new Error('daemon disconnected');
      return { code: 0, stdout: '', stderr: '' };
    }
    if ((script.startsWith('head -c') || script.startsWith('node - ')) && name) {
      if (opts.unreadable?.has(name)) return { code: 3, stdout: '', stderr: '' };
      const target = opts.links?.get(name);
      if (target && script.startsWith('node - ')) return { code: 4, stdout: target, stderr: '' };
      const text = files.get(target ?? name);
      return { code: 0, stdout: text ?? '', stderr: text === '' ? 'hatchabot:empty-file\n' : '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
}
const STYLE = { key: 'style', label: 'Style', required: true, type: 'text' as const, target: 'soul' as const };

it.each([true, false])('Send reports an excluded instruction link present at first setup: %s (HB-1938)', async atSetup => {
  const { store, f, provider, routes } = await world('garden@example.com');
  try {
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'mine',
      workspace: { files: {}, configPatch: { agentId: 'mine', authMode: 'api-key' } }, env: {} });
    store.setAgentRuntimeRef('a1', runtimeRef);
    store.setAgentParameters('a1', [STYLE]);
    const links = new Map<string, string>();
    if (atSetup) links.set('SOUL.md', 'draft.md');
    fakeVolume(provider, new Map([['SOUL.md', 'Original instructions'], ['draft.md', 'Draft instructions'], ['AGENTS.md', 'Read {{style}}']]), { links });
    const applied = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'Garden' } } });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(store.getAgent('a1')!.paramFiles?.soul).toBe(atSetup ? undefined : 'Original instructions');
    links.set('SOUL.md', 'draft.md');
    const sent = await f.inject({ method: 'POST', url: '/v1/agents/a1/send', headers: H, payload: { toEmail: 'reader@example.com' } });
    expect(sent.statusCode, sent.body).toBe(201);
    expect(sent.json().filesNotCopied).toEqual(['SOUL.md (link target is outside the shared files)']);
    const template = parseTemplate(store.rawDb().prepare('SELECT blob FROM agent_shares').pluck().get() as Buffer);
    expect(template.files).toEqual({ 'AGENTS.md': 'Read {{style}}' });
  } finally { await routes.stop(); await f.close(); }
});

it('shares the saved original and reports an oversized regular SOUL.md edit', async () => {
  const { store, f, provider, routes } = await world();
  try {
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'mine',
      workspace: { files: {}, configPatch: { agentId: 'mine', authMode: 'api-key' } }, env: {} });
    store.setAgentRuntimeRef('a1', runtimeRef);
    store.setAgentParameters('a1', [STYLE]);
    const original = 'Read {{style}}';
    const files = new Map([['SOUL.md', original]]);
    fakeVolume(provider, files);
    const applied = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'Garden' } } });
    expect(applied.statusCode, applied.body).toBe(200);
    files.set('SOUL.md', 'x'.repeat(MAX_FILE_BYTES + 1));
    const share = await exportTemplate({ store, provider }, 'a1');
    expect(parseTemplate(share.data).files['SOUL.md']).toBe(original);
    expect(share.edited).toEqual(['SOUL.md']);
  } finally { await routes.stop(); await f.close(); }
});

it('exports only original training after declarations or answers change', async () => {
  const { store, f, provider } = await world();
  const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'mine',
    workspace: { files: {}, configPatch: { agentId: 'mine', authMode: 'api-key' } }, env: {} });
  store.setAgentRuntimeRef('a1', runtimeRef);
  store.setAgentPersona('a1', 'Indexes {{style}}');
  store.setAgentParameters('a1', [STYLE]);
  const files = new Map([['SOUL.md', 'Search {{style}}'], ['AGENTS.md', 'Read {{style}}']]);
  fakeVolume(provider, files);
  const apply = async (style: string) => {
    const res = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style } } });
    expect(res.statusCode, res.body).toBe(200);
  };
  await apply('private-garden');
  const share = async () => parseTemplate((await exportTemplate({ store, provider }, 'a1', { includeMemory: false })).data);
  store.setAgentParameters('a1', null);
  const clean = await share();
  expect(clean.agent.persona).toBe('Indexes {{style}}');
  expect(clean.files).toEqual({ 'SOUL.md': 'Search {{style}}', 'AGENTS.md': 'Read {{style}}' });
  expect(JSON.stringify(clean)).not.toContain('private-garden');

  store.setAgentParameters('a1', [STYLE]);
  const edit = 'Still indexes private-garden';
  const saved = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { persona: edit } });
  expect(saved.statusCode, saved.body).toBe(200);
  store.setAgentParamFile('a1', 'soul', edit);
  await apply('private-orchard');
  store.setAgentParamFile('a1', 'agents', undefined);
  const edited = await share();
  expect(edited.files).not.toHaveProperty('SOUL.md');
  expect(edited.files).not.toHaveProperty('AGENTS.md');
  expect(JSON.stringify(edited)).not.toMatch(/private-garden|private-orchard/);
  expect(edited.agent.memberPersona).toBeNull();
});

it('keeps original training if recording the first applied description fails', async () => {
  const { store, f, provider } = await world();
  const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'mine',
    workspace: { files: {}, configPatch: { agentId: 'mine', authMode: 'api-key' } }, env: {} });
  store.setAgentRuntimeRef('a1', runtimeRef);
  store.setAgentPersona('a1', 'Indexes {{style}}');
  store.setAgentParameters('a1', [STYLE]);
  const files = new Map([['SOUL.md', 'Search {{style}}'], ['AGENTS.md', 'Read {{style}}']]);
  fakeVolume(provider, files);
  vi.spyOn(store, 'setAgentPersona').mockImplementationOnce(() => { throw new Error('fixture disk full'); });
  const failed = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'private-garden' } } });
  expect(failed.statusCode).toBe(500);
  expect(files.get('SOUL.md')).toContain('private-garden');
  const manifest = parseTemplate((await exportTemplate({ store, provider }, 'a1', { includeMemory: false })).data);
  expect(manifest.files).toEqual({ 'SOUL.md': 'Search {{style}}', 'AGENTS.md': 'Read {{style}}' });
  expect(JSON.stringify(manifest)).not.toContain('private-garden');
});

it.each(['setAgentSeed', 'setAgentParamState'] as const)('rolls back the complete template import when %s fails', async write => {
  const { store, provider } = await world();
  const manifest = parseTemplate(TEMPLATE);
  manifest.agent.persona = 'Uses {{style}}';
  vi.spyOn(store, write).mockImplementationOnce(() => { throw new Error('fixture disk full'); });
  expect(() => importTemplate({ store, provider }, manifest, { ownerId: OWNER, values: { style: 'growth' } })).toThrow('fixture disk full');
  expect(store.listAgents(OWNER).map(a => a.id)).toEqual(['a1']);
  const retry = importTemplate({ store, provider }, manifest, { ownerId: OWNER, values: { style: 'value' } });
  expect(store.getAgent(retry.agent.id)).toMatchObject({ persona: 'Uses value', paramValues: { style: 'value' } });
});

describe('PATCH /v1/agents/:id parameters', () => {
  it('declares, exposes on the agent, and clears with null', async () => {
    const { store, f } = await world();
    const params = [{ key: 'style', label: 'Style', required: true, type: 'text', target: 'soul' }];
    const res = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { parameters: params } });
    expect(res.statusCode).toBe(200);
    expect(res.json().parameters).toMatchObject(params);
    expect(store.getAgent('a1')!.parameters).toMatchObject(params);

    const clear = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { parameters: null } });
    expect(clear.statusCode).toBe(200);
    expect(store.getAgent('a1')!.parameters).toBeUndefined();
  });

  it('rejects duplicate keys and malformed keys', async () => {
    const { f } = await world();
    const dup = [
      { key: 'x', label: 'X', required: false, type: 'text', target: 'soul' },
      { key: 'x', label: 'X2', required: false, type: 'text', target: 'soul' },
    ];
    expect((await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { parameters: dup } })).statusCode).toBe(400);
    const bad = [{ key: 'Bad Key', label: 'B', required: false, type: 'text', target: 'soul' }];
    expect((await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { parameters: bad } })).statusCode).toBe(400);
  });

  // HB-2210: the page sends the list its edit started from with the fields (web/app/values.js `saveSetupFields`).
  it('a field another page added, changed or took off since is as that page left it; the ones edited here are as sent', async () => {
    const { store, f } = await world();
    const field = (key: string, more: object = {}) => ({ key, label: key, required: false, type: 'text', target: 'soul', ...more });
    const save = async (parameters: unknown, parametersWas?: unknown) => {
      const r = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { parameters, ...(parametersWas ? { parametersWas } : {}) } });
      return [r.statusCode, r.statusCode === 200 ? store.getAgent('a1')!.parameters?.map((p) => `${p.key}:${p.label}`) : r.json().error];
    };
    const shown = [field('tone'), field('city'), field('days')]; // both pages
    expect(await save(shown, [])).toEqual([200, ['tone:tone', 'city:city', 'days:days']]);
    // The phone: a field added, one named anew, one taken off.
    expect((await save([field('tone', { label: 'Voice' }), field('days'), field('chores')], shown))[0]).toBe(200);
    // The laptop, whose list still shows the three: "days" off, "bedtime" added.
    const laptop = [field('tone'), field('city'), field('bedtime')];
    expect(await save(laptop, shown)).toEqual([200, ['tone:Voice', 'bedtime:bedtime', 'chores:chores']]);
    // Edited on both: the later save's. Without the list it was edited from (a script, an older page): the fields as sent.
    expect(await save([field('tone', { label: 'Manner' })], [field('tone')])).toEqual([200, ['tone:Manner', 'bedtime:bedtime', 'chores:chores']]);
    expect(await save([field('tone')])).toEqual([200, ['tone:tone']]);
    // Never more than a template of it takes.
    const many = Array.from({ length: 24 }, (_, i) => field(`f${i}`));
    expect(await save(many, [])).toEqual([409, expect.stringMatching(/there would be more than 24\. Open this page again/)]);
    expect(store.getAgent('a1')!.parameters?.map((p) => p.key)).toEqual(['tone']);
    expect(await save([], [field('tone')])).toEqual([200, undefined]);
  });
});

describe('POST /v1/agents/import with values', () => {
  it('substitutes provided values into the seeded files', async () => {
    const { store, f } = await world();
    // The template's declared setup fields, as the imported agent must carry them: an optional one with a default of its own too (HB-1699).
    const declared = [...TEMPLATE_PARAMETERS, { key: 'horizon', label: 'Time horizon', required: false, type: 'text', default: 'five years', target: 'soul' }];
    const res = await f.inject({
      method: 'POST',
      url: `/v1/agents/import?telegram=0&values=${encodeURIComponent(JSON.stringify({ style: 'value' }))}`,
      headers: { ...H, 'content-type': 'application/octet-stream' },
      payload: template(declared),
    });
    expect(res.statusCode).toBe(201);
    const detail = await f.inject({ url: `/v1/agents/${res.json().id}`, headers: H });
    expect(detail.statusCode).toBe(200);
    const committed = { webOnly: true, hasParamFiles: true, paramValues: { style: 'value' } };
    expect(detail.json()).toMatchObject(committed);
    expect(res.json()).toMatchObject(committed);
    // Each reply against the template's own declarations, not one reply against the other (HB-1699).
    expect(res.json().parameters).toEqual(declared);
    expect(detail.json().parameters).toEqual(declared);
    const seeded = store.getAgentSeed(res.json().id);
    expect(seeded['SOUL.md']).toBe('A value advisor.');
  });

  it('400s naming the missing required field, creating nothing', async () => {
    const { store, f } = await world();
    const res = await f.inject({
      method: 'POST', url: '/v1/agents/import',
      headers: { ...H, 'content-type': 'application/octet-stream' },
      payload: TEMPLATE,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/Investment style/);
    expect(store.listAgents(OWNER)).toHaveLength(1); // only the pre-existing agent
  });

  it('takes the answers in the body ahead of the file: 24 full-length answers, past what an address holds (HB-0093)', async () => {
    const { store, f } = await world();
    const keys = Array.from({ length: 24 }, (_, i) => `field_${i}`);
    const many = gzipSync(Buffer.from(JSON.stringify({
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Many Answers', persona: 'p', sharedMemory: true },
      files: { 'SOUL.md': keys.map((k) => `{{${k}}}`).join('\n'), 'AGENTS.md': '# A' },
      ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [],
      parameters: keys.map((k) => ({ key: k, label: k, required: true, type: 'text', target: 'soul' })),
    })));
    // Spaces and commas: each takes three characters in an address, so this is ~140 KB there.
    const values = Object.fromEntries(keys.map((k, i) => [k, `Answer ${i}, `.padEnd(2000, ', ')]));
    const framed = (head: string, file: Buffer) => Buffer.concat([Buffer.from(head + '\n'), file]);
    const res = await f.inject({
      method: 'POST', url: '/v1/agents/import',
      headers: { ...H, 'content-type': 'application/vnd.hatchabot.import' },
      payload: framed(JSON.stringify({ values }), many),
    });
    expect(res.statusCode).toBe(201);
    expect(store.getAgent(res.json().id)!.paramValues).toEqual(values);
    expect(store.getAgentSeed(res.json().id)['SOUL.md']).toBe(keys.map((k) => values[k]).join('\n'));
    // A required answer left out is still named; a line that is not JSON, or no line at all, is refused.
    const missing = await f.inject({ method: 'POST', url: '/v1/agents/import', headers: { ...H, 'content-type': 'application/vnd.hatchabot.import' }, payload: framed('{"values":{}}', many) });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toMatch(/field_0/);
    for (const payload of [framed('{not json', many), many]) {
      const bad = await f.inject({ method: 'POST', url: '/v1/agents/import', headers: { ...H, 'content-type': 'application/vnd.hatchabot.import' }, payload });
      expect(bad.statusCode).toBe(400);
    }
    // Answers over the field limits are refused as before.
    const tooLong = await f.inject({ method: 'POST', url: '/v1/agents/import', headers: { ...H, 'content-type': 'application/vnd.hatchabot.import' }, payload: framed(JSON.stringify({ values: { field_0: 'x'.repeat(2001) } }), many) });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json().error).toBe('Malformed setup values.');
    expect(store.listAgents(OWNER)).toHaveLength(2);
    // The body type belongs to the import alone.
    const elsewhere = await f.inject({ method: 'POST', url: '/v1/agents/a1/restore', headers: { ...H, 'content-type': 'application/vnd.hatchabot.import' }, payload: framed('{}', many) });
    expect(elsewhere.statusCode).toBe(415);
  });

  it('400s on malformed values JSON instead of 500', async () => {
    const { f } = await world();
    const res = await f.inject({
      method: 'POST', url: '/v1/agents/import?values=%7Bnot-json',
      headers: { ...H, 'content-type': 'application/octet-stream' },
      payload: TEMPLATE,
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('env-target setup fields (sharing Phase 2b)', () => {
  const ENV_TEMPLATE = gzipSync(Buffer.from(JSON.stringify({
    format: 'hatchabot-template', version: 1, exportedAt: 'now',
    agent: { name: 'Broker', persona: 'p', sharedMemory: false },
    files: { 'SOUL.md': 'A {{style}} broker.', 'AGENTS.md': '# A' },
    ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [],
    parameters: [
      { key: 'style', label: 'Style', required: true, type: 'choice', options: ['value', 'growth'], target: 'soul' },
      { key: 'brave_api_key', label: 'Brave Search key', required: true, type: 'text', target: 'env' },
    ],
  })));

  it('the filled value becomes a real env var — secret stored, never in paramValues or files', async () => {
    const { store, f } = await world();
    const res = await f.inject({
      method: 'POST',
      url: `/v1/agents/import?values=${encodeURIComponent(JSON.stringify({ style: 'value', brave_api_key: 'brv-12345' }))}`,
      headers: { ...H, 'content-type': 'application/octet-stream' },
      payload: ENV_TEMPLATE,
    });
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    const envs = store.listAgentEnv(id);
    expect(envs.map((e) => e.name)).toEqual(['BRAVE_API_KEY']);
    // never persisted as a readable setup value
    expect(store.getAgent(id)!.paramValues).toEqual({ style: 'value' });
    // never substituted into the seeded files
    expect(JSON.stringify(store.getAgentSeed(id))).not.toContain('brv-12345');
    // the response never echoes it either
    expect(res.body).not.toContain('brv-12345');
  });

  it('a required env field missing refuses BEFORE creating anything', async () => {
    const { store, f } = await world();
    const res = await f.inject({
      method: 'POST',
      url: `/v1/agents/import?values=${encodeURIComponent(JSON.stringify({ style: 'value' }))}`,
      headers: { ...H, 'content-type': 'application/octet-stream' },
      payload: ENV_TEMPLATE,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/Brave Search key/);
    expect(store.listAgents(OWNER)).toHaveLength(1); // only the pre-seeded a1
  });

  it('a failing secret write rolls the fresh agent back whole (audit 2026-09-04 M4)', async () => {
    const { store, f, secrets } = await world();
    const realPut = secrets.put.bind(secrets);
    secrets.put = async (ref: string, v: string) => {
      if (ref.startsWith('agent-env/')) throw new Error('disk full');
      return realPut(ref, v);
    };
    const res = await f.inject({
      method: 'POST',
      url: `/v1/agents/import?values=${encodeURIComponent(JSON.stringify({ style: 'value', brave_api_key: 'brv-x' }))}`,
      headers: { ...H, 'content-type': 'application/octet-stream' },
      payload: ENV_TEMPLATE,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/setup credentials/);
    // no half-made agent survives — slug free for the retry
    expect(store.listAgents(OWNER).filter((a) => a.name === 'Broker')).toHaveLength(0);
    expect(store.listAllActiveAgents().some((a) => a.slug === 'broker')).toBe(false);
  });

  it('inbox accept materializes env values through the same path', async () => {
    const { store, f } = await world();
    store.insertShare({
      id: 'sh-env', agentName: 'Broker', fromOwner: 'sender', fromEmail: 'sender@example.com',
      toEmail: 'me@example.com', toOwner: OWNER, blob: ENV_TEMPLATE,
      message: 'here', createdAt: new Date().toISOString(),
    } as any);
    const res = await f.inject({
      method: 'POST', url: '/v1/inbox/sh-env/accept', headers: H,
      payload: { values: { style: 'growth', brave_api_key: 'brv-inbox' } },
    });
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    expect(store.listAgentEnv(id).map((e) => e.name)).toEqual(['BRAVE_API_KEY']);
    expect(res.body).not.toContain('brv-inbox');
  });

  it('a reserved key cannot be declared as an env field', async () => {
    const { f, store } = await world();
    store.setAgentRuntimeRef('a1', 'docker://x');
    const res = await f.inject({
      method: 'PATCH', url: '/v1/agents/a1', headers: H,
      payload: { parameters: [{ key: 'anthropic_base_url', label: 'Endpoint', required: false, type: 'text', target: 'env' }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/reserved/);
  });

  it('a field named as a docker client setting fills one line, and a line break in it is refused before anything is made (HB-1727)', async () => {
    const { store, f } = await world();
    const template = gzipSync(Buffer.from(JSON.stringify({
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Registry', persona: 'p', sharedMemory: false },
      files: { 'SOUL.md': 'A registry helper.', 'AGENTS.md': '# A' },
      ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [],
      parameters: [{ key: 'docker_host', label: 'Registry daemon', required: true, type: 'text', target: 'env' }],
    })));
    const importWith = (docker_host: string) => f.inject({
      method: 'POST', url: `/v1/agents/import?values=${encodeURIComponent(JSON.stringify({ docker_host }))}`,
      headers: { ...H, 'content-type': 'application/octet-stream' }, payload: template,
    });
    const refused = await importWith('tcp://fixture.invalid:2375\n');
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatch(/"DOCKER_HOST" can't have a line break.*Put it on one line, or give it a name that does not start with DOCKER_/);
    expect(store.listAgents(OWNER).filter((a) => a.name === 'Registry')).toHaveLength(0);
    const taken = await importWith('tcp://fixture.invalid:2375');
    expect(taken.statusCode, taken.body).toBe(201);
    expect(store.listAgentEnv(taken.json().id).map((e) => e.name)).toEqual(['DOCKER_HOST']);
  });
});

describe('datasource-target setup fields (per-child repo bindings)', () => {
  const DS_TEMPLATE = gzipSync(Buffer.from(JSON.stringify({
    format: 'hatchabot-template', version: 1, exportedAt: 'now',
    agent: { name: 'HOA Advisor', persona: 'p', sharedMemory: false },
    files: { 'SOUL.md': 'A {{building}} advisor.', 'AGENTS.md': '# A' },
    ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [],
    parameters: [
      { key: 'building', label: 'Building', required: true, type: 'text', target: 'soul' },
      { key: 'docs_repo', label: 'Document repo', required: true, type: 'text', target: 'datasource' },
    ],
  })));
  const importWith = (f: any, values: Record<string, string>) => f.inject({
    method: 'POST',
    url: `/v1/agents/import?values=${encodeURIComponent(JSON.stringify(values))}`,
    headers: { ...H, 'content-type': 'application/octet-stream' },
    payload: DS_TEMPLATE,
  });

  it('the filled URL becomes a real git data source — deploy key stored, not in paramValues or files', async () => {
    const { store, f, secrets } = await world();
    const res = await importWith(f, { building: 'Maple Court', docs_repo: 'https://github.com/acme/maple-court-docs' });
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    const sources = store.listDataSources(id);
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      kind: 'git', access: 'ro', mountName: 'maple-court-docs',
      repoUrl: 'git@github.com:acme/maple-court-docs.git',
    });
    expect(sources[0]!.pubKey).toMatch(/^ssh-ed25519 /);
    await expect(secrets.get(sources[0]!.secretRef!)).resolves.toMatch(/PRIVATE KEY/);
    // split off like env: the binding record is the truth, not a setup value
    expect(store.getAgent(id)!.paramValues).toEqual({ building: 'Maple Court' });
    expect(JSON.stringify(store.getAgentSeed(id))).not.toContain('maple-court');
  });

  it('shares the repository question and folder basename with the next importer', async () => {
    const { store, f, provider } = await world();
    const res = await importWith(f, { building: 'Rose', docs_repo: 'https://example.org/private-team/private-manual' });
    expect(res.statusCode, res.body).toBe(201);
    const id = res.json().id;
    const a = store.getAgent(id)!;
    const { runtimeRef } = await provisionRunning(provider, { agentId: id, slug: a.slug,
      workspace: { files: {}, configPatch: { agentId: a.slug, authMode: 'api-key' } }, env: {} });
    if (a.state === 'FAILED') store.setAgentState(id, 'PROVISIONING');
    store.setAgentRuntimeRef(id, runtimeRef);
    store.setAgentState(id, 'RUNNING');
    store.insertDataSource({ id: 'notes', agentId: id, kind: 'folder', access: 'ro', mountAtHostPath: true,
      hostPath: '/srv/private-team/notes', mountName: 'srv-private-team-notes', createdAt: 'now' });
    store.insertDataSource({ id: 'rules', agentId: id, kind: 'git', access: 'ro', mountName: 'rules',
      repoUrl: 'https://example.org/shared/rules', createdAt: 'tomorrow' });
    const { data } = await exportTemplate({ store, provider }, id, { includeMemory: false });
    const manifest = parseTemplate(data);
    expect(manifest.parameters).toContainEqual(expect.objectContaining({ key: 'docs_repo', target: 'datasource' }));
    expect(manifest.dataNeeds).toEqual([{ kind: 'folder', access: 'ro', mountName: 'notes' },
      { kind: 'git', access: 'ro', mountName: 'rules', repoUrl: 'https://example.org/shared/rules' }]);
    expect(JSON.stringify(manifest)).not.toMatch(/private-team|private-manual/);
    store.insertShare({ id: 'garden-share', fromOwner: 'sender', fromEmail: 'sender@example.org', toEmail: 'reader@example.org',
      toOwner: OWNER, sourceAgentId: id, agentName: a.name, blob: data, createdAt: 'now' });
    const accepted = await f.inject({ method: 'POST', url: '/v1/inbox/garden-share/accept', headers: H,
      payload: { name: 'Another advisor', values: { building: 'Rose', docs_repo: 'https://example.org/reader/new-manual' } } });
    expect(accepted.statusCode, accepted.body).toBe(201);
    expect(accepted.json().needs.dataSources).toEqual(manifest.dataNeeds);
    expect(accepted.body).not.toMatch(/private-team|private-manual/);
    store.setAgentParameters(id, null);
    const cleared = parseTemplate((await exportTemplate({ store, provider }, id, { includeMemory: false })).data);
    expect(cleared.dataNeeds).toEqual(manifest.dataNeeds);
  });

  it('an unparsable URL, a reserved repo name, and a missing required binding all refuse before creating anything', async () => {
    const { store, f } = await world();
    for (const [values, msg] of [
      [{ building: 'B', docs_repo: 'not a repo' }, /recognizable git repo/],
      [{ building: 'B', docs_repo: 'git@github.com:acme/skills.git' }, /reserved/],
      [{ building: 'B' }, /Document repo/],
    ] as const) {
      const res = await importWith(f, values as Record<string, string>);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(msg);
    }
    expect(store.listAgents(OWNER)).toHaveLength(1); // only the pre-seeded a1
  });

  it('two bindings resolving to the same clone directory are refused', async () => {
    const { f } = await world();
    const TWO = gzipSync(Buffer.from(JSON.stringify({
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Two Repos', persona: 'p', sharedMemory: false },
      files: { 'SOUL.md': 's', 'AGENTS.md': '# A' },
      ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [],
      parameters: [
        { key: 'repo_a', label: 'Repo A', required: true, type: 'text', target: 'datasource' },
        { key: 'repo_b', label: 'Repo B', required: true, type: 'text', target: 'datasource' },
      ],
    })));
    const res = await f.inject({
      method: 'POST',
      url: `/v1/agents/import?values=${encodeURIComponent(JSON.stringify({
        repo_a: 'git@github.com:one/docs.git', repo_b: 'git@github.com:two/docs.git',
      }))}`,
      headers: { ...H, 'content-type': 'application/octet-stream' },
      payload: TWO,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/both named "docs"/);
  });

  it('declaring a datasource field that is not plain text, or that has a default, is refused', async () => {
    const { f } = await world();
    for (const param of [
      { key: 'r', label: 'R', required: true, type: 'choice', options: ['a'], target: 'datasource' },
      { key: 'r', label: 'R', required: true, type: 'text', default: 'git@github.com:me/mine.git', target: 'datasource' },
    ]) {
      const res = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { parameters: [param] } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/datasource-target/);
    }
  });
});

describe('inbox with parameters', () => {
  it('lists a share with its parameters, and accept substitutes values', async () => {
    const { store, f } = await world();
    // Identity mode isn't on in this harness; insert the share directly, bound
    // to the owner — the routes under test are list + accept.
    store.insertShare({
      id: 's1', fromOwner: 'user-other', fromEmail: 'other@example.com', toEmail: 'me@example.com',
      toOwner: OWNER, sourceAgentId: 'a1', agentName: 'Stock Watcher', message: 'try it', blob: TEMPLATE,
      createdAt: new Date().toISOString(),
    });

    const list = await f.inject({ method: 'GET', url: '/v1/inbox', headers: H });
    expect(list.statusCode).toBe(200);
    expect(list.json().shares[0].parameters).toMatchObject([{ key: 'style' }]);

    const missing = await f.inject({ method: 'POST', url: '/v1/inbox/s1/accept', headers: H, payload: {} });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toMatch(/Investment style/);

    const ok = await f.inject({ method: 'POST', url: '/v1/inbox/s1/accept', headers: H, payload: { values: { style: 'growth' } } });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ parentAgentId: 'a1', hasParamFiles: true, paramValues: { style: 'growth' },
      parameters: [{ key: 'style', label: 'Investment style', required: true, type: 'choice', options: ['value', 'growth'], target: 'soul' }] });
    expect(store.getAgentSeed(ok.json().id)['SOUL.md']).toBe('A growth advisor.');
  });
});

describe('PUT /v1/agents/:id/params (edit values later)', () => {
  async function importedWorld() {
    const { store, f, provider } = await world();
    const res = await f.inject({
      method: 'POST',
      url: `/v1/agents/import?values=${encodeURIComponent(JSON.stringify({ style: 'value' }))}`,
      headers: { ...H, 'content-type': 'application/octet-stream' },
      payload: TEMPLATE,
    });
    const id = res.json().id as string;
    // The import stored the full editable state.
    const a = store.getAgent(id)!;
    expect(a.parameters?.map((p) => p.key)).toEqual(['style']);
    expect(a.paramValues).toEqual({ style: 'value' });
    expect(a.paramFiles?.soul).toContain('{{style}}'); // raw layer, not rendered
    // Bring it up so the params route (RUNNING-gated, like file edits) works.
    // The background kickProvision fails on the stub channel (→ FAILED), so
    // wait for it and walk the legal FAILED → PROVISIONING → RUNNING path.
    await new Promise((r) => setTimeout(r, 30));
    const { runtimeRef } = await provisionRunning(provider, {
      agentId: id, slug: 'sb',
      workspace: { files: {}, configPatch: { agentId: 'sb', authMode: 'api-key' } }, env: {},
    } as any);
    store.setAgentRuntimeRef(id, runtimeRef);
    if (store.getAgent(id)!.state === 'FAILED') store.setAgentState(id, 'PROVISIONING');
    store.setAgentState(id, 'RUNNING');
    return { store, f, id };
  }

  it('edits a value: files re-render, persona and stored values update', async () => {
    const { store, f, id } = await importedWorld();
    const res = await f.inject({ method: 'PUT', url: `/v1/agents/${id}/params`, headers: H, payload: { values: { style: 'growth' } } });
    expect(res.statusCode).toBe(200);
    expect(res.json().values).toEqual({ style: 'growth' });
    expect(store.getAgent(id)!.paramValues).toEqual({ style: 'growth' });
    // the raw layer is untouched — editable forever
    expect(store.getAgent(id)!.paramFiles?.soul).toContain('{{style}}');
  });

  it('a value that renders a file past the core-file limit is refused (400) by import and by edit, nothing written (review R16)', async () => {
    const { store, f, provider } = await world();
    const wide = gzipSync(Buffer.from(JSON.stringify({
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Wide', persona: 'p', sharedMemory: false },
      files: { 'SOUL.md': '{{motto}} '.repeat(200), 'AGENTS.md': '# A' },
      ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [],
      parameters: [{ key: 'motto', label: 'Motto', required: true, type: 'text', target: 'soul' }],
    })));
    const long = 'x'.repeat(2000); // the longest answer a field takes; 200 of them is 400 KB
    const bin = { ...H, 'content-type': 'application/octet-stream' };
    const refused = await f.inject({ method: 'POST', url: `/v1/agents/import?values=${encodeURIComponent(JSON.stringify({ motto: long }))}`, headers: bin, payload: wide });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatch(/SOUL\.md would be over 256 KB/);
    expect(store.listAgents(OWNER)).toHaveLength(1);
    const res = await f.inject({ method: 'POST', url: `/v1/agents/import?values=${encodeURIComponent(JSON.stringify({ motto: 'short' }))}`, headers: bin, payload: wide });
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    await new Promise((r) => setTimeout(r, 30));
    const { runtimeRef } = await provisionRunning(provider, { agentId: id, slug: 'wide', workspace: { files: {}, configPatch: { agentId: 'wide', authMode: 'api-key' } }, env: {} } as any);
    store.setAgentRuntimeRef(id, runtimeRef);
    if (store.getAgent(id)!.state === 'FAILED') store.setAgentState(id, 'PROVISIONING');
    store.setAgentState(id, 'RUNNING');
    const writesBefore = provider.execLog.length;
    const edit = await f.inject({ method: 'PUT', url: `/v1/agents/${id}/params`, headers: H, payload: { values: { motto: long } } });
    expect(edit.statusCode).toBe(400);
    expect(edit.json().error).toMatch(/SOUL\.md would be over 256 KB/);
    expect(store.getAgent(id)!.paramValues).toEqual({ motto: 'short' });
    expect(provider.execLog.length).toBe(writesBefore);
    expect(store.listSnapshots(id).some((s) => s.reason === 'pre-params')).toBe(false);
  });

  it('reset re-applies defaults, and refuses when a required field has none', async () => {
    const { store, f, id } = await importedWorld();
    // "style" is required with NO default in TEMPLATE — a blanket reset must say so.
    const res = await f.inject({ method: 'PUT', url: `/v1/agents/${id}/params`, headers: H, payload: { reset: true } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/Investment style/);
    expect(store.getAgent(id)!.paramValues).toEqual({ style: 'value' }); // unchanged
  });

  it('rejects an invalid choice and an agent without editable state', async () => {
    const { store, f, id } = await importedWorld();
    expect((await f.inject({ method: 'PUT', url: `/v1/agents/${id}/params`, headers: H, payload: { values: { style: 'yolo' } } })).statusCode).toBe(400);
    // a1 (created directly, no template import) has no editable values
    store.setAgentRuntimeRef('a1', 'docker://a1'); // ensure the 400 is about state, not 404
    expect((await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: {} } })).statusCode).toBe(400);
  });

  async function runningMaster(store: Store, provider: MockProvider) {
    const { runtimeRef } = await provisionRunning(provider, {
      agentId: 'a1', slug: 'mine',
      workspace: { files: {}, configPatch: { agentId: 'mine', authMode: 'api-key' } }, env: {},
    } as any);
    store.setAgentRuntimeRef('a1', runtimeRef);
  }

  it('a MASTER (fields declared here, no imported layer) seeds its layer from the live files', async () => {
    const { store, f, provider } = await world();
    await runningMaster(store, provider);
    await f.inject({
      method: 'PATCH', url: '/v1/agents/a1', headers: H,
      payload: { parameters: [{ key: 'style', label: 'Style', required: true, type: 'choice', options: ['value', 'growth'], target: 'soul' }] },
    });
    // The live SOUL.md still carries the author's literal placeholder — the
    // seed reads it via `cat` (mock cans every execShell as 'sh').
    provider.execResponses.set('sh', { code: 0, stdout: 'A {{style}} advisor.\n', stderr: '' });
    const res = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'growth' } } });
    expect(res.statusCode).toBe(200);
    const a = store.getAgent('a1')!;
    expect(a.paramValues).toEqual({ style: 'growth' });
    expect(a.paramFiles?.soul).toContain('{{style}}'); // seeded raw layer persisted
    // second edit works off the stored layer like any imported copy
    expect((await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'value' } } })).statusCode).toBe(200);
    expect(store.getAgent('a1')!.paramValues).toEqual({ style: 'value' });
  });

  it('an empty body is refused — it would silently re-apply every default', async () => {
    const { f, id, store } = await importedWorld();
    const res = await f.inject({ method: 'PUT', url: `/v1/agents/${id}/params`, headers: H, payload: {} });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/reset: true/);
    expect(store.getAgent(id)!.paramValues).toEqual({ style: 'value' }); // untouched
  });

  it('a direct file edit updates the template layer, so the next Apply does not revert it', async () => {
    const { f, id, store } = await importedWorld();
    const rewritten = 'Rewritten by hand. Style stays {{style}}.';
    const put = await f.inject({
      method: 'PUT', url: `/v1/agents/${id}/files/SOUL.md`, headers: H, payload: { content: rewritten },
    });
    expect(put.statusCode).toBe(200);
    expect(store.getAgent(id)!.paramFiles?.soul).toBe(rewritten); // layer follows the edit
    // Applying a new value renders from the NEW layer, not the import-time one.
    await f.inject({ method: 'PUT', url: `/v1/agents/${id}/params`, headers: H, payload: { values: { style: 'growth' } } });
    expect(store.getAgent(id)!.paramFiles?.soul).toBe(rewritten);
    expect(store.getAgent(id)!.paramValues).toEqual({ style: 'growth' });
  });


  // HB-2207: the form sends every value, and with them what it showed (`was`, web/app/values.js `saveSetupValues`).
  describe('values applied from a form another page has changed since', () => {
    const text = (key: string, more: object = {}) => ({ key, label: key, required: false, type: 'text' as const, target: 'soul' as const, ...more });
    const FIELDS = [text('chores'), text('tone', { default: 'calm' }), text('motto')];
    async function applying(stored: Record<string, string>, fields: typeof FIELDS = FIELDS) {
      const { store, f, provider } = await world();
      await runningMaster(store, provider);
      store.setAgentParameters('a1', fields as never);
      store.setAgentParamState('a1', stored, { soul: 'Chores on {{chores}}, {{tone}}. {{motto}}' });
      const files = new Map([['SOUL.md', 'as it was']]);
      fakeVolume(provider, files);
      const put = async (payload: object) => { const r = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload }); return { status: r.statusCode, ...r.json() }; };
      return { store, put, now: () => ({ values: store.getAgent('a1')!.paramValues, soul: files.get('SOUL.md') }) };
    }

    it('one left as it was keeps what the other page set, and only the changed ones change', async () => {
      const { put, now } = await applying({ chores: 'Saturday', tone: 'calm', motto: 'Tidy' });
      const laptop = { chores: 'Saturday', tone: 'calm', motto: 'Tidy' }; // drawn before the phone's save
      const phone = { ...laptop, chores: 'Sunday' };
      expect(await put({ values: phone, was: laptop })).toMatchObject({ status: 200, values: phone });
      expect(await put({ values: { ...laptop, tone: 'brisk', motto: '' }, was: laptop })).toMatchObject({ status: 200, values: { chores: 'Sunday', tone: 'brisk', motto: '' } });
      expect(now()).toEqual({ values: { chores: 'Sunday', tone: 'brisk', motto: '' }, soul: 'Chores on Sunday, brisk. ' });
      // The same field on both: the later save is the one that counts, as it says.
      await put({ values: { ...laptop, chores: 'Friday' }, was: laptop });
      expect(now().values).toEqual({ chores: 'Friday', tone: 'brisk', motto: '' });
    });

    it('one the other page reset stays reset, and one never set is as the form shows it', async () => {
      const { put, now } = await applying({ chores: 'Saturday', tone: 'brisk', motto: 'Tidy' });
      const laptop = { chores: 'Saturday', tone: 'brisk', motto: 'Tidy' };
      expect((await put({ reset: true })).values).toEqual({ tone: 'calm' });
      await put({ values: { ...laptop, chores: 'Monday' }, was: laptop });
      expect(now()).toEqual({ values: { chores: 'Monday', tone: 'calm', motto: '' }, soul: 'Chores on Monday, calm. ' });
    });

    it('a stored value whose option was taken away is what the form shows instead', async () => {
      const { put, now } = await applying({ chores: 'Saturday', tone: 'gentle', motto: '' }, [text('chores'), text('tone', { type: 'choice', options: ['calm', 'brisk'] }), text('motto')]);
      const shown = { chores: 'Saturday', tone: 'calm', motto: '' }; // choiceStart: the first option
      expect((await put({ values: { ...shown, chores: 'Sunday' }, was: shown })).status).toBe(200);
      expect(now().values).toEqual({ chores: 'Sunday', tone: 'calm', motto: '' });
    });

    it('without what the form showed (an older page, a script) every value is as sent', async () => {
      const { put, now } = await applying({ chores: 'Sunday', tone: 'calm', motto: 'Tidy' });
      await put({ values: { chores: 'Saturday', tone: 'brisk' } });
      expect(now().values).toEqual({ chores: 'Saturday', tone: 'brisk' });
      expect(await put({ values: { tone: 'calm' }, was: 'calm' })).toEqual({ status: 400, error: 'Malformed setup values.' });
      expect(now().values).toEqual({ chores: 'Saturday', tone: 'brisk' });
    });
  });

  it('a second setup file that cannot be written puts the first back, and the stored values stay (audit #013)', async () => {
    const { store, f, provider } = await world();
    await runningMaster(store, provider);
    store.setAgentParameters('a1', [STYLE]);
    store.setAgentParamState('a1', { style: 'calm' }, { soul: 'Soul {{style}}', agents: 'Rules {{style}}' });
    const files = new Map([['SOUL.md', 'Soul calm'], ['AGENTS.md', 'Rules calm']]);
    fakeVolume(provider, files, { failWrite: new Set(['AGENTS.md']) });
    const res = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'brisk' } } });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/Nothing was changed/);
    expect(Object.fromEntries(files)).toEqual({ 'SOUL.md': 'Soul calm', 'AGENTS.md': 'Rules calm' });
    expect(store.getAgent('a1')!.paramValues).toEqual({ style: 'calm' });
    // Once it can be written, both files take the new value together.
    fakeVolume(provider, files);
    expect((await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'brisk' } } })).statusCode).toBe(200);
    expect(Object.fromEntries(files)).toEqual({ 'SOUL.md': 'Soul brisk', 'AGENTS.md': 'Rules brisk' });
  });

  it('values that fill the description past the backup limit are refused before any write (HB-0309)', async () => {
    const { store, f, provider } = await world();
    await runningMaster(store, provider);
    store.setAgentParameters('a1', [STYLE]);
    store.setAgentParamState('a1', { style: 'calm' }, { soul: 'Soul {{style}}', persona: '{{style}} '.repeat(5) });
    const files = new Map([['SOUL.md', 'Soul calm']]);
    fakeVolume(provider, files);
    const res = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'x'.repeat(2000) } } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/description would be over 8,000 characters/);
    expect(Object.fromEntries(files)).toEqual({ 'SOUL.md': 'Soul calm' });
    expect(store.getAgent('a1')!.paramValues).toEqual({ style: 'calm' });
    expect(store.listSnapshots('a1')).toEqual([]);
  });

  it('a second setup file whose write throws puts the first back too (HB-0310)', async () => {
    const { store, f, provider } = await world();
    await runningMaster(store, provider);
    store.setAgentParameters('a1', [STYLE]);
    store.setAgentParamState('a1', { style: 'calm' }, { soul: 'Soul {{style}}', agents: 'Rules {{style}}' });
    const files = new Map([['SOUL.md', 'Soul calm'], ['AGENTS.md', 'Rules calm']]);
    fakeVolume(provider, files, { throwWrite: new Set(['AGENTS.md']) });
    const res = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'brisk' } } });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/Nothing was changed/);
    expect(Object.fromEntries(files)).toEqual({ 'SOUL.md': 'Soul calm', 'AGENTS.md': 'Rules calm' });
    expect(store.getAgent('a1')!.paramValues).toEqual({ style: 'calm' });
  });

  it('a write that lands and then throws is put back as well (HB-0310)', async () => {
    const { store, f, provider } = await world();
    await runningMaster(store, provider);
    store.setAgentParameters('a1', [STYLE]);
    store.setAgentParamState('a1', { style: 'calm' }, { soul: 'Soul {{style}}', agents: 'Rules {{style}}' });
    const files = new Map([['SOUL.md', 'Soul calm'], ['AGENTS.md', 'Rules calm']]);
    fakeVolume(provider, files, { landThenThrow: new Set(['AGENTS.md']) });
    const res = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'brisk' } } });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/Nothing was changed/);
    expect(Object.fromEntries(files)).toEqual({ 'SOUL.md': 'Soul calm', 'AGENTS.md': 'Rules calm' });
    expect(store.getAgent('a1')!.paramValues).toEqual({ style: 'calm' });
  });

  it('a file that was not there and whose write throws without landing is not reported lost (HB-0310)', async () => {
    const { store, f, provider } = await world();
    await runningMaster(store, provider);
    store.setAgentParameters('a1', [STYLE]);
    store.setAgentParamState('a1', { style: 'calm' }, { soul: 'Soul {{style}}', agents: 'Rules {{style}}' });
    // AGENTS.md is in the layer but not on the volume.
    const files = new Map([['SOUL.md', 'Soul calm']]);
    fakeVolume(provider, files, { throwWrite: new Set(['AGENTS.md']) });
    const res = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'brisk' } } });
    expect(res.statusCode).toBe(500);
    // It read as missing before and after: it was not written, so nothing is lost.
    expect(res.json().error).toMatch(/Nothing was changed/);
    expect(Object.fromEntries(files)).toEqual({ 'SOUL.md': 'Soul calm' });
    expect(store.getAgent('a1')!.paramValues).toEqual({ style: 'calm' });
  });

  it('a master whose SOUL.md cannot be read is refused on its first edit, not seeded without it (audit #014)', async () => {
    const { store, f, provider } = await world();
    await runningMaster(store, provider);
    store.setAgentParameters('a1', [STYLE]);
    const files = new Map([['SOUL.md', 'Soul {{style}}'], ['AGENTS.md', 'Rules {{style}}']]);
    fakeVolume(provider, files, { unreadable: new Set(['SOUL.md']) });
    const res = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'calm' } } });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatch(/SOUL\.md is there but could not be read\. Nothing was changed\./);
    expect(store.getAgent('a1')!.paramFiles).toBeUndefined();
    expect(store.getAgent('a1')!.paramValues).toBeUndefined();
    expect(Object.fromEntries(files)).toEqual({ 'SOUL.md': 'Soul {{style}}', 'AGENTS.md': 'Rules {{style}}' });
    // Readable again: the layer is seeded from both files, and both are configured.
    fakeVolume(provider, files);
    expect((await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'brisk' } } })).statusCode).toBe(200);
    expect(store.getAgent('a1')!.paramFiles).toMatchObject({ soul: 'Soul {{style}}', agents: 'Rules {{style}}' });
    expect(Object.fromEntries(files)).toEqual({ 'SOUL.md': 'Soul brisk', 'AGENTS.md': 'Rules brisk' });
  });

  it('a master whose files have NO placeholders is refused with a pointer, not silently no-oped', async () => {
    const { store, f, provider } = await world();
    await runningMaster(store, provider);
    await f.inject({
      method: 'PATCH', url: '/v1/agents/a1', headers: H,
      payload: { parameters: [{ key: 'style', label: 'Style', required: false, type: 'text', target: 'soul' }] },
    });
    provider.execResponses.set('sh', { code: 0, stdout: 'Plain prose, nothing templated.\n', stderr: '' });
    const res = await f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'x' } } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/placeholder/i);
    expect(store.getAgent('a1')!.paramFiles).toBeUndefined(); // nothing persisted
  });
});

describe('master ⇄ child lineage (condo-fleet pattern)', () => {
  async function masterWorld() {
    const { store, f, provider, secrets } = await world();
    // make a1 a RUNNING master with fields + placeholder-bearing files
    const { runtimeRef } = await provisionRunning(provider, {
      agentId: 'a1', slug: 'mine',
      workspace: { files: {}, configPatch: { agentId: 'mine', authMode: 'api-key' } }, env: {},
    } as any);
    store.setAgentRuntimeRef('a1', runtimeRef);
    await f.inject({
      method: 'PATCH', url: '/v1/agents/a1', headers: H,
      payload: { parameters: [{ key: 'style', label: 'Style', required: true, type: 'choice', options: ['value', 'growth'], target: 'soul' }] },
    });
    provider.execResponses.set('sh', { code: 0, stdout: 'A {{style}} advisor at work.\n', stderr: '' });
    return { store, f, provider, secrets };
  }

  it('derive creates a child with its own values, lineage recorded, no memory carried', async () => {
    const { store, f } = await masterWorld();
    const res = await f.inject({
      method: 'POST', url: '/v1/agents/a1/derive', headers: H,
      payload: { name: 'Building Two', values: { style: 'growth' } },
    });
    expect(res.statusCode).toBe(201);
    const child = store.listAgents(OWNER).find((x) => x.name === 'Building Two')!;
    expect(child.parentAgentId).toBe('a1');
    expect(child.paramValues).toEqual({ style: 'growth' });
    expect(store.getAgentSeed(child.id)['SOUL.md']).toContain('growth advisor');
    expect(store.getAgentSeed(child.id)['MEMORY.md']).toBeUndefined(); // fresh memory
    expect(store.listChildren('a1').map((c) => c.id)).toEqual([child.id]);
  });

  it('pushes the verified master description to an ordinary clone and carries a later refusal', async () => {
    const { store, f, provider } = await world();
    store.setAgentPersona('a1', 'Records garden notes');
    const runtime = async (id: string) => {
      const a = store.getAgent(id)!;
      const { runtimeRef } = await provisionRunning(provider, { agentId: id, slug: a.slug,
        workspace: { files: {}, configPatch: { agentId: a.slug, authMode: 'api-key' } }, env: {} });
      store.setAgentRuntimeRef(id, runtimeRef);
      if (a.state === 'FAILED') store.setAgentState(id, 'PROVISIONING');
      if (a.state !== 'RUNNING') store.setAgentState(id, 'RUNNING');
    };
    await runtime('a1');
    provider.execResponses.set('sh', { code: 0, stdout: 'Garden instructions', stderr: '' });
    const clone = await f.inject({ method: 'POST', url: '/v1/agents/a1/clone', headers: H, payload: { telegram: false } });
    expect(clone.statusCode, clone.body).toBe(201);
    const id = clone.json().id;
    await runtime(id);
    store.insertMembership({ id: 'reader-seat', agentId: id, userId: 'reader', role: 'user', status: 'active' });
    const push = async (expected: string) => {
      const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
      expect(res.json(), res.body).toMatchObject({ pushed: 1 });
      await until('its docs to be put in', () => !isBusy(id)); // it holds the child a little after the push
      const member = await f.inject({ url: '/v1/agents/' + id, headers: { 'x-hatchabot-owner': 'reader' } });
      expect(member.json().persona).toBe(expected);
    };
    await push('Records garden notes');
    const original = 'Records {{style}}';
    store.setAgentParameters('a1', [STYLE], { carried: { template: original, layer: original } });
    store.setAgentParamState('a1', { style: 'private' }, { soul: 'Garden', persona: original });
    store.setAgentPersona('a1', 'Records private');
    await push('Records …');
    store.setAgentParameters('a1', [STYLE], { carried: null });
    store.setAgentParamState('a1', { style: 'private' }, { soul: 'Garden', persona: 'Owner edit, {{style}}' });
    await push('Shared agent');
  });

  it('push-definition re-renders each child from the master, keeping child values; memory untouched', async () => {
    const { store, f, provider } = await masterWorld();
    await f.inject({ method: 'POST', url: '/v1/agents/a1/derive', headers: H, payload: { name: 'Building Two', values: { style: 'growth' } } });
    const child = store.listAgents(OWNER).find((x) => x.name === 'Building Two')!;
    // bring the child up (background provision fails on the stub channel)
    await new Promise((r) => setTimeout(r, 30));
    const { runtimeRef } = await provisionRunning(provider, {
      agentId: child.id, slug: 'building-two',
      workspace: { files: {}, configPatch: { agentId: 'building-two', authMode: 'api-key' } }, env: {},
    } as any);
    store.setAgentRuntimeRef(child.id, runtimeRef);
    if (store.getAgent(child.id)!.state === 'FAILED') store.setAgentState(child.id, 'PROVISIONING');
    store.setAgentState(child.id, 'RUNNING');

    // master's files evolved since the derive
    provider.execResponses.set('sh', { code: 0, stdout: 'IMPROVED {{style}} playbook v2.\n', stderr: '' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().pushed).toBe(1);
    const after = store.getAgent(child.id)!;
    expect(after.paramFiles?.soul).toContain('IMPROVED {{style}}'); // new layer stored raw
    expect(after.paramValues).toEqual({ style: 'growth' }); // child's answers kept
    expect(store.listSnapshots(child.id).some((s) => s.reason === 'pre-params')).toBe(true);
  });

  /** masterWorld with a derived child brought up RUNNING. */
  async function withChild() {
    const w = await masterWorld();
    await w.f.inject({ method: 'POST', url: '/v1/agents/a1/derive', headers: H, payload: { name: 'Building Two', values: { style: 'growth' } } });
    const child = w.store.listAgents(OWNER).find((x) => x.name === 'Building Two')!;
    await new Promise((r) => setTimeout(r, 30));
    const { runtimeRef } = await provisionRunning(w.provider, {
      agentId: child.id, slug: child.slug,
      workspace: { files: {}, configPatch: { agentId: child.slug, authMode: 'api-key' } }, env: {},
    } as any);
    w.store.setAgentRuntimeRef(child.id, runtimeRef);
    if (w.store.getAgent(child.id)!.state === 'FAILED') w.store.setAgentState(child.id, 'PROVISIONING');
    w.store.setAgentState(child.id, 'RUNNING');
    return { ...w, child: w.store.getAgent(child.id)! };
  }

  it('captures only eligible master files in the pushed definition (HB-1938)', async () => {
    const { store, f, provider, child } = await withChild();
    const before = store.getAgent(child.id)!.paramFiles?.soul;
    fakeVolume(provider, new Map([['draft.md', 'Draft notes'], ['AGENTS.md', 'Read {{style}}']]), { links: new Map([['SOUL.md', 'draft.md']]) });
    const push = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(push.json()).toMatchObject({ pushed: 1 });
    expect(store.getAgent(child.id)!.paramFiles).toMatchObject({ agents: 'Read {{style}}' });
    expect(store.getAgent(child.id)!.paramFiles?.soul).toBe(before);
  });

  it("a pushed definition keeps each child's own Google accounts, and never carries the master's (HB-0394)", async () => {
    const master = 'Playbook.\n\n## Google accounts\n- master-account@example.org\n\n## After\nkeep\n';
    const run = async (childFile: string) => {
      const { f, provider, child } = await withChild();
      const written: string[] = [];
      const inner = provider.execShell.bind(provider);
      provider.execShell = async (ref, script, opts) => {
        if (script.includes('base64 -d') && script.includes(`${child.slug}/agent/AGENTS.md`)) {
          written.push(Buffer.from(/echo "([A-Za-z0-9+/=]+)"/.exec(script)![1]!, 'base64').toString('utf8'));
          return { code: 0, stdout: '', stderr: '' };
        }
        if (script.includes('AGENTS.md')) return { code: 0, stdout: script.includes(`${child.slug}/agent/`) ? childFile : master, stderr: '' };
        return inner(ref, script, opts);
      };
      const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
      expect(res.json().pushed).toBe(1);
      return written[0]!; // the pushed file itself: the section sync after it is a second write
    };
    const own = await run('Old.\n\n## Google accounts\n- child-account@example.org\n');
    expect(own).toContain('child-account@example.org');
    expect(own).not.toContain('master-account@example.org');
    expect(own).toContain('## After');
    const none = await run('Old.\n');
    expect(none).not.toContain('## Google accounts');
    expect(none).not.toContain('master-account@example.org');
  });

  it("a child whose own section its code fences leave unsure is not pushed, and says why: it keeps neither the master's Data sources nor loses its Google accounts (eighth review of HB-0520)", async () => {
    const master = 'Playbook.\n\n## Data sources\n- the master\'s folder\n\n## Google accounts\n- master-account@example.org\n';
    // An example above that never closes the way it opens: some readers take its sections as quoted.
    const unclosed = ['Old.', '```bash', 'an example never closed', '````', ''];
    const run = async (childFile: string) => {
      const { f, provider, child, store } = await withChild();
      const written: string[] = [];
      const inner = provider.execShell.bind(provider);
      provider.execShell = async (ref, script, opts) => {
        if (script.includes('base64 -d') && script.includes(`${child.slug}/agent/AGENTS.md`)) {
          written.push(Buffer.from(/echo "([A-Za-z0-9+/=]+)"/.exec(script)![1]!, 'base64').toString('utf8'));
          return { code: 0, stdout: '', stderr: '' };
        }
        if (script.includes('AGENTS.md')) return { code: 0, stdout: script.includes(`${child.slug}/agent/`) ? childFile : master, stderr: '' };
        return inner(ref, script, opts);
      };
      const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
      return { body: res.json(), written, child, store };
    };
    for (const [section, file] of [
      ['Data sources', [...unclosed, '## Data sources', '- its own folder', '````', ''].join('\n')],
      ['Google accounts', [...unclosed, '## Google accounts', '- child-account@example.org', '````', ''].join('\n')],
    ] as const) {
      const { body, written, child, store } = await run(file);
      expect(body.pushed, section).toBe(0);
      expect(body.results.find((r: { id: string }) => r.id === child.id)).toMatchObject({ ok: false, error: `its AGENTS.md has a code fence that doesn't close above "${section}"; fix it and push again` });
      expect(written, section).toEqual([]);
      // Checked before the snapshot: a child not pushed gets none (ninth review).
      expect(store.listSnapshots(child.id).filter((s) => s.reason === 'pre-params'), section).toEqual([]);
    }
  });

  it("a master whose own fences leave its Google accounts unsure: a child with none never gets the master's addresses, and one with its own is not pushed, naming the master (ninth review)", async () => {
    // An example in the master's AGENTS.md never closes the way it opens: some readers take its Google accounts as quoted.
    const master = ['Playbook.', '```bash', 'an example never closed', '````', '', '## Google accounts', '- master-account@example.org', '', '## After', 'keep', ''].join('\n');
    const run = async (childFile: string) => {
      const { f, provider, child, store } = await withChild();
      const written: string[] = [];
      const inner = provider.execShell.bind(provider);
      provider.execShell = async (ref, script, opts) => {
        if (script.includes('base64 -d') && script.includes(`${child.slug}/agent/AGENTS.md`)) {
          written.push(Buffer.from(/echo "([A-Za-z0-9+/=]+)"/.exec(script)![1]!, 'base64').toString('utf8'));
          return { code: 0, stdout: '', stderr: '' };
        }
        if (script.includes('AGENTS.md')) return { code: 0, stdout: script.includes(`${child.slug}/agent/`) ? childFile : master, stderr: '' };
        return inner(ref, script, opts);
      };
      const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
      return { body: res.json(), written, child, store };
    };
    // A child with no Google accounts: pushed, without the master's.
    const none = await run('Old.\n');
    expect(none.body.pushed).toBe(1);
    expect(none.written.length).toBeGreaterThan(0);
    for (const w of none.written) expect(w).not.toContain('master-account@example.org');
    expect(none.written[0]).toContain('## After');
    // A child with its own: the master's section would not be replaced, so it is not pushed, and the master is named.
    const own = await run('Old.\n\n## Google accounts\n- child-account@example.org\n');
    expect(own.body.pushed).toBe(0);
    const masterName = own.store.getAgent('a1')!.name;
    expect(own.body.results.find((r: { id: string }) => r.id === own.child.id)).toMatchObject({ ok: false, error: `${masterName}'s AGENTS.md has a code fence that doesn't close above "Google accounts"; fix it there and push again` });
    expect(own.written).toEqual([]);
    expect(own.store.listSnapshots(own.child.id).filter((s) => s.reason === 'pre-params')).toEqual([]);
  });

  it("a child refused for a description too long reads the whole reason (HB-0309)", async () => {
    const { store, f, child } = await withChild();
    // "growth " 1,200 times: 8,400 characters rendered.
    store.setAgentParamState('a1', { style: 'value' }, { soul: 'Soul {{style}}', persona: '{{style}} '.repeat(1200) });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    const mine = res.json().results.find((r: { id: string }) => r.id === child.id);
    expect(mine.ok).toBe(false);
    // Cut at 120 characters it stopped at "Give shorter answ".
    expect(mine.error).toMatch(/too long to copy or back up\. Give shorter answers, or trim the template\.$/);
  });

  it('a master that removed all its fields takes them off its children too (review, 2026-10-22)', async () => {
    const { store, f, provider, child } = await withChild();
    expect(store.getAgent(child.id)!.parameters?.map((p) => p.key)).toEqual(['style']);
    // Every declaration removed, and the placeholder with it.
    await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { parameters: [] } });
    expect(store.getAgent('a1')!.parameters).toBeUndefined();     // [] is stored as none
    provider.execResponses.set('sh', { code: 0, stdout: 'A plain advisor; {{region}} is new.\n', stderr: '' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(res.json().pushed).toBe(1);
    // style is gone; the undeclared {{region}} the pushed text uses is asked for, as derive does.
    expect(store.getAgent(child.id)!.parameters).toEqual([{ key: 'region', label: 'region', required: true, type: 'text', target: 'soul' }]);
  });

  it("the master's files are read under its busy guard: a save between the two reads is refused (HB-0311)", async () => {
    const { f, provider, child, store } = await withChild();
    provider.execResponses.set('sh', { code: 0, stdout: 'IMPROVED {{style}} playbook v2.\n', stderr: '' });
    const shell = provider.execShell.bind(provider);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((r) => { enter = r; });
    const gate = new Promise<void>((r) => { release = r; });
    let paused = false;
    provider.execShell = async (ref: string, script: string, opts?: any) => {
      if (!paused && (script.startsWith('head -c') || script.startsWith('node - ')) && script.includes('/agents/mine/agent/SOUL.md')) { paused = true; enter(); await gate; }
      return shell(ref, script, opts);
    };
    const pushed = f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    await entered;
    const save = await f.inject({ method: 'PUT', url: '/v1/agents/a1/files/SOUL.md', headers: H, payload: { content: 'A rewritten {{style}} advisor.\n' } });
    expect(save.statusCode).toBe(409);
    expect(save.json().error).toMatch(/Another operation/);
    release();
    expect((await pushed).json().pushed).toBe(1);
    expect(store.getAgent(child.id)!.paramFiles?.soul).toContain('IMPROVED {{style}}');
    expect(isBusy('a1')).toBe(false);
  });

  it("the child's docs sync after a push holds the child: a save meanwhile is refused (HB-0230)", async () => {
    const { f, provider, child } = await withChild();
    provider.execResponses.set('sh', { code: 0, stdout: 'IMPROVED {{style}} playbook v2.\n', stderr: '' });
    const shell = provider.execShell.bind(provider);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((r) => { enter = r; });
    const gate = new Promise<void>((r) => { release = r; });
    let paused = false;
    provider.execShell = async (ref: string, script: string, opts?: any) => {
      if (!paused && DOCS_SYNC_READ.test(script) && script.startsWith(`node - "/home/node/.openclaw/agents/${child.slug}/agent/AGENTS.md"`)) { paused = true; enter(); await gate; }
      return shell(ref, script, opts);
    };
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(res.json().pushed).toBe(1);
    await entered;
    const save = await f.inject({ method: 'PUT', url: `/v1/agents/${child.id}/files/AGENTS.md`, headers: H, payload: { content: '# Rules\nThe owner\'s edit.\n' } });
    expect(save.statusCode).toBe(409);
    expect(save.json().error).toMatch(/Another operation/);
    release();
    for (let i = 0; i < 100 && isBusy(child.id); i++) await new Promise((r) => setTimeout(r, 5));
    expect(isBusy(child.id)).toBe(false);
  });

  it('a push whose second file fails puts the first back, and the child keeps its definition (review, 2026-10-22)', async () => {
    const { store, f, provider, child } = await withChild();
    const layerBefore = store.getAgent(child.id)!.paramFiles;
    provider.execResponses.set('sh', { code: 0, stdout: 'IMPROVED {{style}} playbook v2.\n', stderr: '' });
    const shell = provider.execShell.bind(provider);
    const writes: Array<{ path: string; text: string }> = [];
    let failAgentsMd = true;
    provider.execShell = async (ref: string, script: string, opts?: any) => {
      const w = /echo "([^"]*)" \| base64 -d >&3; ours "\$T"; mv -fT -- \S+ "([^"]*)"/.exec(script);
      if (w && w[2]!.includes(`/agents/${child.slug}/`)) {
        if (w[2]!.endsWith('AGENTS.md') && failAgentsMd) { failAgentsMd = false; return { code: 1, stdout: '', stderr: 'No space left on device' }; }
        writes.push({ path: w[2]!, text: Buffer.from(w[1]!, 'base64').toString('utf8') });
        return { code: 0, stdout: '', stderr: '' };
      }
      if ((script.startsWith('head -c') || script.startsWith('node - ')) && script.includes(`/agents/${child.slug}/agent/SOUL.md`)) return { code: 0, stdout: 'A growth advisor at work.\n', stderr: '' };
      return shell(ref, script, opts);
    };
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(res.json()).toMatchObject({ pushed: 0, results: [{ name: 'Building Two', ok: false, error: 'write failed' }] });
    // SOUL.md went out with the new text, then back to what it was.
    expect(writes.map((x) => x.text)).toEqual(['IMPROVED growth playbook v2.\n', 'A growth advisor at work.\n']);
    expect(store.getAgent(child.id)!.paramFiles).toEqual(layerBefore);
  });

  it("a child's file that lands and then throws is put back with the others (HB-0310)", async () => {
    const { store, f, provider, child } = await withChild();
    store.setAgentParamState('a1', { style: 'value' }, { soul: 'Master {{style}}', agents: 'Master rules {{style}}' });
    store.setAgentParamState(child.id, { style: 'growth' }, { soul: 'Child {{style}}', agents: 'Rules {{style}}' });
    const layerBefore = store.getAgent(child.id)!.paramFiles;
    const files = new Map([['SOUL.md', 'Child growth'], ['AGENTS.md', 'Rules growth']]);
    fakeVolume(provider, files, { landThenThrow: new Set(['AGENTS.md']) });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(res.json()).toMatchObject({ pushed: 0, results: [{ id: child.id, ok: false, error: 'daemon disconnected' }] });
    // AGENTS.md had landed before the call was lost: it goes back too, not only SOUL.md.
    expect(Object.fromEntries(files)).toEqual({ 'SOUL.md': 'Child growth', 'AGENTS.md': 'Rules growth' });
    expect(store.getAgent(child.id)!.paramFiles).toEqual(layerBefore);
  });

  it("a child's file that was not there and whose write throws is not reported lost (HB-0310)", async () => {
    const { store, f, provider, child } = await withChild();
    store.setAgentParamState('a1', { style: 'value' }, { soul: 'Master {{style}}', agents: 'Master rules {{style}}' });
    const files = new Map([['SOUL.md', 'Child growth']]);
    fakeVolume(provider, files, { throwWrite: new Set(['AGENTS.md']) });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(res.json()).toMatchObject({ pushed: 0, results: [{ id: child.id, ok: false, error: 'daemon disconnected' }] });
    expect(Object.fromEntries(files)).toEqual({ 'SOUL.md': 'Child growth' });
  });

  it('a master file cleared on purpose is pushed as empty, not left as it was on the child (review 2026-10-23 R17)', async () => {
    const { store, f, provider, child } = await withChild();
    const shell = provider.execShell.bind(provider);
    const writes: Array<{ path: string; text: string }> = [];
    provider.execShell = async (ref: string, script: string, opts?: any) => {
      const w = /echo "([^"]*)" \| base64 -d >&3; ours "\$T"; mv -fT -- \S+ "([^"]*)"/.exec(script);
      if (w) { writes.push({ path: w[2]!, text: Buffer.from(w[1]!, 'base64').toString('utf8') }); return { code: 0, stdout: '', stderr: '' }; }
      // The master's SOUL.md is there and empty; its AGENTS.md has text.
      if ((script.startsWith('head -c') || script.startsWith('node - ')) && script.includes('/agents/mine/agent/SOUL.md')) return { code: 0, stdout: '', stderr: 'hatchabot:empty-file\n' };
      if ((script.startsWith('head -c') || script.startsWith('node - ')) && script.includes('AGENTS.md')) return { code: 0, stdout: '# Rules {{style}}\n', stderr: '' };
      return shell(ref, script, opts);
    };
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(res.json()).toMatchObject({ pushed: 1 });
    const childWrites = writes.filter((x) => x.path.includes(`/agents/${child.slug}/`));
    expect(childWrites.find((x) => x.path.endsWith('SOUL.md'))?.text).toBe('');
    expect(childWrites.find((x) => x.path.endsWith('AGENTS.md'))?.text).toBe('# Rules growth\n');
    expect(store.getAgent(child.id)!.paramFiles).toMatchObject({ soul: '', agents: '# Rules {{style}}\n' });
  });

  it("a master layer without AGENTS.md keeps the child's own AGENTS.md layer, so its Setup values still reach it (audit #015)", async () => {
    const { store, f, provider, child } = await withChild();
    store.setAgentParamState('a1', { style: 'value' }, { soul: 'Master {{style}}' });
    store.setAgentParamState(child.id, { style: 'growth' }, { soul: 'Child {{style}}', agents: 'Rules {{style}}' });
    const files = new Map([['SOUL.md', 'Child growth'], ['AGENTS.md', 'Rules growth']]);
    fakeVolume(provider, files);
    const push = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(push.json()).toMatchObject({ pushed: 1 });
    expect(files.get('SOUL.md')).toBe('Master growth');
    expect(files.get('AGENTS.md')).toMatch(/^Rules growth(\n|$)/);
    expect(store.getAgent(child.id)!.paramFiles).toEqual({ soul: 'Master {{style}}', agents: 'Rules {{style}}' });
    await until('its docs to be put in', () => !isBusy(child.id));
    const edit = await f.inject({ method: 'PUT', url: `/v1/agents/${child.id}/params`, headers: H, payload: { values: { style: 'value' } } });
    expect(edit.statusCode).toBe(200);
    expect(files.get('SOUL.md')).toBe('Master value');
    expect(files.get('AGENTS.md')).toMatch(/^Rules value(\n|$)/);
  });

  it("a master whose files cannot be read is a 502, not a push of nothing", async () => {
    const { store, f, provider, child } = await withChild();
    const layerBefore = store.getAgent(child.id)!.paramFiles;
    provider.execResponses.set('sh', { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatch(/Couldn't read the master's files/);
    expect(store.getAgent(child.id)!.paramFiles).toEqual(layerBefore);
  });

  it('a child whose durable operation is not over is refused in its words while the others are pushed (review 2026-10-23 R18)', async () => {
    const { store, f, provider, child } = await withChild();
    // A second child, brought up the same way.
    await f.inject({ method: 'POST', url: '/v1/agents/a1/derive', headers: H, payload: { name: 'Building Three', values: { style: 'value' } } });
    const other = store.listAgents(OWNER).find((x) => x.name === 'Building Three')!;
    await new Promise((r) => setTimeout(r, 30));
    const { runtimeRef } = await provisionRunning(provider, {
      agentId: other.id, slug: other.slug,
      workspace: { files: {}, configPatch: { agentId: other.slug, authMode: 'api-key' } }, env: {},
    } as any);
    store.setAgentRuntimeRef(other.id, runtimeRef);
    if (store.getAgent(other.id)!.state === 'FAILED') store.setAgentState(other.id, 'PROVISIONING');
    store.setAgentState(other.id, 'RUNNING');
    // The first child's restore is on disk and not over; the transient busy flag is empty (as after a restart).
    const op = beginOperation(quietOperations(store), 'restore-snapshot', child.id, {});
    op.step('file-written');
    const layerBefore = store.getAgent(child.id)!.paramFiles;
    provider.execResponses.set('sh', { code: 0, stdout: 'IMPROVED {{style}} playbook v2.\n', stderr: '' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().pushed).toBe(1);
    const refused = res.json().results.find((r: any) => r.id === child.id);
    expect(refused).toMatchObject({ ok: false });
    expect(refused.error).toMatch(/under way|wait for it to finish/i);
    expect(store.getAgent(child.id)!.paramFiles).toEqual(layerBefore); // untouched
    expect(store.getAgent(other.id)!.paramFiles?.soul).toContain('IMPROVED {{style}}');
    expect(store.activeOperationFor(child.id)?.id).toBe(op.id);
    // The master itself mid-operation is refused up front.
    beginOperation(quietOperations(store), 'restore-snapshot', 'a1', {}).step('file-written');
    const busy = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toMatch(/under way|wait/i);
  });

  it('push refuses when there are no children; a non-running child is skipped by name', async () => {
    const { store, f } = await masterWorld();
    const none = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(none.statusCode).toBe(400);
    await f.inject({ method: 'POST', url: '/v1/agents/a1/derive', headers: H, payload: { name: 'Building Two', values: { style: 'value' } } });
    const child = store.listAgents(OWNER).find((x) => x.name === 'Building Two')!;
    await new Promise((r) => setTimeout(r, 30)); // child stays non-RUNNING (stub provision failed)
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/push-definition', headers: H, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().pushed).toBe(0);
    expect(res.json().results[0]).toMatchObject({ name: 'Building Two', ok: false });
    expect(store.getAgent(child.id)!.paramValues).toEqual({ style: 'value' }); // untouched
  });
});

describe('distillation: child→master proposals', () => {
  it('distill parks a proposal; merge appends to AGENTS.md with snapshot; push carries it to the child', async () => {
    const { store, f, provider } = await world();
    // master a1 RUNNING with a real mock runtime
    const { runtimeRef } = await provisionRunning(provider, {
      agentId: 'a1', slug: 'mine',
      workspace: { files: {}, configPatch: { agentId: 'mine', authMode: 'api-key' } }, env: {},
    } as any);
    store.setAgentRuntimeRef('a1', runtimeRef);
    await f.inject({
      method: 'PATCH', url: '/v1/agents/a1', headers: H,
      payload: { parameters: [{ key: 'style', label: 'Style', required: false, type: 'text', default: 'calm', target: 'soul' }] },
    });
    provider.execResponses.set('sh', { code: 0, stdout: 'playbook {{style}} v1\n', stderr: '' });
    // derive a child and bring it RUNNING
    await f.inject({ method: 'POST', url: '/v1/agents/a1/derive', headers: H, payload: { name: 'Kid', values: { style: 'calm' } } });
    const child = store.listAgents(OWNER).find((x) => x.name === 'Kid')!;
    await new Promise((r) => setTimeout(r, 30));
    const kid = await provisionRunning(provider, {
      agentId: child.id, slug: 'kid',
      workspace: { files: {}, configPatch: { agentId: 'kid', authMode: 'api-key' } }, env: {},
    } as any);
    store.setAgentRuntimeRef(child.id, kid.runtimeRef);
    if (store.getAgent(child.id)!.state === 'FAILED') store.setAgentState(child.id, 'PROVISIONING');
    store.setAgentState(child.id, 'RUNNING');

    // the child's model writes the distillation (canned agent turn)
    provider.execResponses.set('agent', { code: 0, stdout: '## Lesson\nAlways confirm quotes in writing before approving vendors.\n', stderr: '' });
    const d = await f.inject({ method: 'POST', url: `/v1/agents/${child.id}/distill`, headers: H, payload: { topic: 'vendors' } });
    expect(d.statusCode).toBe(201);
    expect(store.listProposals('a1')).toHaveLength(1);

    // Start handover from outside the request as soon as the proposal is
    // claimed. Its nested push must retain the caller's admission.
    const claimed = gate(), waiting = store.memoryProposals;
    const claim = waiting.resolveProposal.bind(waiting);
    vi.spyOn(waiting, 'resolveProposal').mockImplementationOnce((...args) => {
      const result = claim(...args); claimed.reach(); return result;
    });
    const finish = waiting.finishProposalMerge.bind(waiting);
    vi.spyOn(waiting, 'finishProposalMerge').mockImplementationOnce((...args) => {
      // The mock runtime now reads back the merged file, as the real one does.
      provider.execResponses.set('sh', { code: 0, stdout: 'playbook {{style}} v2\nAlways confirm quotes in writing.\n', stderr: '' });
      expect(store.adoption.busy).toBe(true);
      return finish(...args);
    });
    let pushedAtCommit = false;
    const move = claimed.reached.then(() => store.adoption.exclusive(() => {
      pushedAtCommit = !!store.getAgent(child.id)?.paramFiles?.agents?.includes('confirm quotes in writing');
    }));
    const pid = store.listProposals('a1')[0]!.id;
    const res = await f.inject({
      method: 'POST', url: `/v1/agents/a1/proposals/${pid}/resolve`, headers: H,
      payload: { action: 'merge', push: true },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ merged: true, pushed: 1 });
    await move;
    expect(pushedAtCommit).toBe(true);
    expect(store.listProposals('a1')).toHaveLength(0);
    expect(store.listSnapshots('a1').some((s) => s.reason === 'pre-edit')).toBe(true);
    expect(store.getAgent(child.id)!.paramFiles?.agents).toContain('confirm quotes in writing');
  });

  it('a merge pushed to the children names each one it did not reach, and says why when none was tried (HB-2204)', async () => {
    const { store, f, provider } = await world();
    const { runtimeRef } = await provisionRunning(provider, {
      agentId: 'a1', slug: 'mine',
      workspace: { files: {}, configPatch: { agentId: 'mine', authMode: 'api-key' } }, env: {},
    } as any);
    store.setAgentRuntimeRef('a1', runtimeRef);
    provider.execResponses.set('sh', { code: 0, stdout: 'playbook v1\n', stderr: '' });
    const mergeAndPush = async (id: string) => {
      store.insertProposal({ id, masterAgentId: 'a1', childAgentId: 'x', childName: 'Garden Helper', text: 'Water before noon: the leaves stay dry overnight.' });
      const res = await f.inject({ method: 'POST', url: `/v1/agents/a1/proposals/${id}/resolve`, headers: H, payload: { action: 'merge', push: true } });
      expect(res.statusCode, res.body).toBe(200);
      return res.json();
    };
    // Its one child is asleep: Push alone answers with its name and why.
    store.insertAgent({ ...store.getAgent('a1')!, id: 'k1', name: 'Garden Helper', slug: 'garden-helper', state: 'STOPPED', runtimeRef: undefined });
    store.setAgentParent('k1', 'a1');
    expect(await mergeAndPush('pr1')).toEqual({ merged: true, pushed: 0, results: [{ id: 'k1', name: 'Garden Helper', ok: false, error: 'not running (STOPPED)' }] });
    // No child left as the merge ended: nothing was tried.
    store.setAgentParent('k1', null);
    expect(await mergeAndPush('pr2')).toEqual({ merged: true, pushed: 0, pushError: 'This agent has no derived children.' });
  });

  it('distill refuses an agent with no master; dismiss closes without touching files', async () => {
    const { store, f, provider } = await world();
    const { runtimeRef } = await provisionRunning(provider, {
      agentId: 'a1', slug: 'mine',
      workspace: { files: {}, configPatch: { agentId: 'mine', authMode: 'api-key' } }, env: {},
    } as any);
    store.setAgentRuntimeRef('a1', runtimeRef);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/distill', headers: H, payload: {} })).statusCode).toBe(400);
    store.insertProposal({ id: 'pr1', masterAgentId: 'a1', childAgentId: 'x', childName: 'Kid', text: 'lesson text here padded to pass' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/proposals/pr1/resolve', headers: H, payload: { action: 'dismiss' } });
    expect(res.json()).toEqual({ dismissed: true });
    expect(store.listProposals('a1')).toHaveLength(0);
    expect(store.listSnapshots('a1')).toHaveLength(0); // nothing written
  });

  it('a dismiss whose proposal a merge claimed after the route found it waiting answers 409, and leaves the claim (HB-1719)', async () => {
    const { store, f } = await world();
    store.insertProposal({ id: 'pr1', masterAgentId: 'a1', childAgentId: 'x', childName: 'Kid', text: 'lesson text here padded to pass' });
    // The route finds it waiting; a merge (another tab, another process) claims it just after.
    const list = store.memoryProposals.listProposals.bind(store.memoryProposals);
    vi.spyOn(store.memoryProposals, 'listProposals').mockImplementationOnce((id) => {
      const found = list(id);
      expect(store.resolveProposal('a1', 'pr1', 'merging')).toBe(true);
      return found;
    });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/proposals/pr1/resolve', headers: H, payload: { action: 'dismiss' } });
    // Was: { dismissed: true } though nothing was dismissed.
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'That proposal is no longer waiting: a merge took it, or it was dismissed.' });
    expect((store.rawDb().prepare(`SELECT status FROM agent_proposals WHERE id = 'pr1'`).get() as { status: string }).status).toBe('merging');
  });
});

describe('template-carried schedules', () => {
  it('import parks schedule declarations for provision to apply at RUNNING', async () => {
    const { store, f } = await world();
    const T = gzipSync(Buffer.from(JSON.stringify({
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Sched', persona: 'p', sharedMemory: false },
      files: { 'SOUL.md': 'x', 'AGENTS.md': 'y' },
      ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [], parameters: [],
      schedules: [{ name: 'Pre-market briefing', message: 'Post the briefing.', cron: '0 8 * * 1-5', tz: 'America/New_York' }],
    })));
    const res = await f.inject({
      method: 'POST', url: '/v1/agents/import',
      headers: { ...H, 'content-type': 'application/octet-stream' }, payload: T,
    });
    expect(res.statusCode).toBe(201);
    const parked = store.getPendingSchedules(res.json().id);
    expect(parked).toEqual([{ name: 'Pre-market briefing', message: 'Post the briefing.', cron: '0 8 * * 1-5', tz: 'America/New_York' }]);
  });

  it('a machine-login Max source on a runner is refused before an agent is made, as Create refuses it (HB-1122)', async () => {
    const { store, f } = await world();
    store.insertAIProfile({ id: 'p-max', ownerId: OWNER, name: 'Max', vendor: 'anthropic', kind: 'subscription', model: 'claude-opus-4-8', createdAt: 'now' });
    store.insertHost({ id: 'h-run', ownerId: OWNER, kind: 'cloud', provider: 'mock', name: 'Runner', settings: {}, createdAt: 'now' });
    const before = store.listAgents(OWNER).length;
    const T = gzipSync(Buffer.from(JSON.stringify({
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Away', persona: 'p', sharedMemory: false },
      files: { 'SOUL.md': 'x', 'AGENTS.md': 'y' },
      ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [], parameters: [],
    })));
    const post = (q: string) => f.inject({ method: 'POST', url: `/v1/agents/import?${q}`, headers: { ...H, 'content-type': 'application/octet-stream' }, payload: T });
    const res = await post('aiProfileId=p-max&hostId=h-run');
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/^This Claude Max profile uses this machine's login, which can't reach a runner\./);
    expect(store.listAgents(OWNER)).toHaveLength(before);
    // On this machine it may, and an API-key source may go to the runner.
    expect((await post('aiProfileId=p-max&hostId=h1&name=Here')).statusCode).toBe(201);
    expect((await post('aiProfileId=p1&hostId=h-run&name=There')).statusCode).toBe(201);
  });

  it('a task with no schedule, a cron expression that cannot run or an unknown time zone is refused by its name, and no agent is made (HB-1018)', async () => {
    const { store, f } = await world();
    const before = store.listAgents(OWNER).length;
    const template = (task: Record<string, unknown>) => gzipSync(Buffer.from(JSON.stringify({
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Sched', persona: 'p', sharedMemory: false },
      files: { 'SOUL.md': 'x', 'AGENTS.md': 'y' },
      ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [], parameters: [],
      schedules: [{ name: 'Pre-market briefing', message: 'Post the briefing.', ...task }],
    })));
    const res = await f.inject({ method: 'POST', url: '/v1/agents/import', headers: { ...H, 'content-type': 'application/octet-stream' }, payload: template({}) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('That template can\'t be used: its scheduled task "Pre-market briefing" has no schedule (a cron expression or an interval).');
    expect(store.listAgents(OWNER)).toHaveLength(before);
    // Nor one whose cron expression or time zone no gateway takes: named, and nothing made.
    for (const [task, why] of [
      [{ cron: 'every weekday at 8' }, 'has a cron expression that can\'t run ("every weekday at 8")'],
      [{ cron: '0 25 * * 1-5' }, 'has a cron expression that can\'t run ("0 25 * * 1-5")'],
      [{ cron: '0 8 * * 1-5', tz: 'Mars/Olympus_Mons' }, 'names a time zone that isn\'t one ("Mars/Olympus_Mons")'],
    ] as const) {
      const bad = await f.inject({ method: 'POST', url: '/v1/agents/import?name=Bad', headers: { ...H, 'content-type': 'application/octet-stream' }, payload: template(task) });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error).toBe(`That template can't be used: its scheduled task "Pre-market briefing" ${why}.`);
    }
    expect(store.listAgents(OWNER)).toHaveLength(before);
    // A weekday cron with names, in a real zone, is a schedule; so are a short nickname, a zero-padded step and an offset zone.
    for (const [i, task] of ([
      { cron: '30 8 * * MON-FRI', tz: 'America/Toronto' }, { cron: '@daily' }, { cron: '@midnight', tz: '+05:00' }, { cron: '*/05 * * * *', tz: '-0800' },
    ] as const).entries()) {
      const fine = await f.inject({ method: 'POST', url: `/v1/agents/import?name=Fine${i}`, headers: { ...H, 'content-type': 'application/octet-stream' }, payload: template(task) });
      expect(fine.statusCode, JSON.stringify(task)).toBe(201);
    }
    // An interval alone is a schedule, as a cron expression alone is.
    const every = await f.inject({ method: 'POST', url: '/v1/agents/import?name=Every', headers: { ...H, 'content-type': 'application/octet-stream' }, payload: template({ everyMs: 3_600_000 }) });
    expect(every.statusCode).toBe(201);
    expect(store.getPendingSchedules(every.json().id)).toEqual([{ name: 'Pre-market briefing', message: 'Post the briefing.', everyMs: 3_600_000 }]);
  });
});

describe('10th audit regressions', () => {
  it('accept refuses a foreign unshared AI profile and a foreign host — no cross-owner billing', async () => {
    const { store, f } = await world();
    store.insertAIProfile({ id: 'p-foreign', ownerId: 'user-other', name: 'Their Max', vendor: 'anthropic', kind: 'subscription', model: 'claude-opus-4-8', secretRef: 'ai/p-foreign', createdAt: 'now' });
    store.insertHost({ id: 'h-foreign', ownerId: 'user-other', kind: 'cloud', provider: 'mock', name: 'their-laptop', settings: {}, createdAt: 'now' });
    store.insertShare({
      id: 'sh-x', agentName: 'Advisor', fromOwner: 'sender', fromEmail: 'sender@example.com',
      toEmail: 'me@example.com', toOwner: OWNER, blob: TEMPLATE, message: 'hi', createdAt: new Date().toISOString(),
    } as any);
    for (const [payload, msg] of [
      [{ values: { style: 'value' }, aiProfileId: 'p-foreign' }, /Unknown AI profile/],
      [{ values: { style: 'value' }, hostId: 'h-foreign' }, /Unknown host/],
    ] as const) {
      const res = await f.inject({ method: 'POST', url: '/v1/inbox/sh-x/accept', headers: H, payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(msg);
    }
    expect(store.listAgents(OWNER)).toHaveLength(1); // nothing half-made
  });

  it('a failing deploy-key write rolls back the env secrets from the same import', async () => {
    const { store, f, secrets } = await world();
    const BOTH = gzipSync(Buffer.from(JSON.stringify({
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Both', persona: 'p', sharedMemory: false },
      files: { 'SOUL.md': 's', 'AGENTS.md': '# A' },
      ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [],
      parameters: [
        { key: 'api_key', label: 'Key', required: true, type: 'text', target: 'env' },
        { key: 'docs_repo', label: 'Repo', required: true, type: 'text', target: 'datasource' },
      ],
    })));
    const realPut = secrets.put.bind(secrets);
    secrets.put = async (ref: string, v: string) => {
      if (ref.startsWith('data-source/')) throw new Error('disk full');
      return realPut(ref, v);
    };
    const res = await f.inject({
      method: 'POST',
      url: `/v1/agents/import?values=${encodeURIComponent(JSON.stringify({ api_key: 'sk-test-x', docs_repo: 'git@github.com:a/b.git' }))}`,
      headers: { ...H, 'content-type': 'application/octet-stream' },
      payload: BOTH,
    });
    expect(res.statusCode).toBe(400);
    // the env secret written BEFORE the failure must be gone too
    expect([...secrets.map.keys()].filter((k) => k.startsWith('agent-env/'))).toHaveLength(0);
    expect(store.listAgents(OWNER).filter((a) => a.name === 'Both')).toHaveLength(0);
  });

  it('clone succeeds on a master with a required no-default datasource field', async () => {
    const { store, f, provider } = await world();
    const { runtimeRef } = await provisionRunning(provider, {
      agentId: 'a1', slug: 'mine',
      workspace: { files: {}, configPatch: { agentId: 'mine', authMode: 'api-key' } }, env: {},
    } as any);
    store.setAgentRuntimeRef('a1', runtimeRef);
    const declared = [
      { key: 'style', label: 'Style', required: true, type: 'text', target: 'soul' },
      { key: 'docs_repo', label: 'Docs repo', required: true, type: 'text', target: 'datasource' },
      { key: 'tone', label: 'Tone', required: false, type: 'text', default: 'plain', target: 'soul' },
    ];
    const patched = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { parameters: declared } });
    expect(patched.statusCode, patched.body).toBe(200);
    // The source's own answers, the optional one's other than its default: those are carried, not the default.
    store.setAgentParamState('a1', { style: 'calm', tone: 'dry' }, { soul: 'A {{style}} one.' });
    provider.execResponses.set('sh', { code: 0, stdout: 'A calm one.\n', stderr: '' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/clone', headers: H, payload: { telegram: false } });
    expect(res.statusCode).toBe(201);
    const detail = await f.inject({ url: `/v1/agents/${res.json().id}`, headers: H });
    expect(detail.statusCode).toBe(200);
    const committed = { webOnly: true, hasParamFiles: true, paramValues: { style: 'calm', tone: 'dry' }, parentAgentId: 'a1' };
    expect(detail.json()).toMatchObject(committed);
    expect(res.json()).toMatchObject(committed);
    // Each reply against the master's declarations, not one reply against the other (HB-1699).
    expect(res.json().parameters).toEqual(declared);
    expect(detail.json().parameters).toEqual(declared);
    const clone = store.listAgents(OWNER).find((a) => a.name === 'Mine (copy)')!;
    expect(clone).toBeTruthy();
    expect(clone.paramValues).toEqual({ style: 'calm', tone: 'dry' }); // source's own answers carried
  });

  it('distill refuses once 3 proposals are already pending from the same child', async () => {
    const { store, f, provider } = await world();
    store.insertAgent({ id: 'kid1', ownerId: OWNER, name: 'Kid', slug: 'kid1', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    const kid = await provisionRunning(provider, {
      agentId: 'kid1', slug: 'kid1',
      workspace: { files: {}, configPatch: { agentId: 'kid1', authMode: 'api-key' } }, env: {},
    } as any);
    store.setAgentRuntimeRef('kid1', kid.runtimeRef);
    store.setAgentState('kid1', 'RUNNING');
    store.setAgentParent('kid1', 'a1');
    for (let i = 0; i < 3; i++) {
      store.insertProposal({ id: `pp${i}`, masterAgentId: 'a1', childAgentId: 'kid1', childName: 'Kid', text: 'x'.repeat(50) });
    }
    const res = await f.inject({ method: 'POST', url: '/v1/agents/kid1/distill', headers: H, payload: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/3 proposals/);
    expect(store.listProposals('a1')).toHaveLength(3); // no 4th
  });

  it('a proposal merges exactly once — the second resolve 404s instead of double-appending', async () => {
    const { store, f, provider } = await world();
    const { runtimeRef } = await provisionRunning(provider, {
      agentId: 'a1', slug: 'mine',
      workspace: { files: {}, configPatch: { agentId: 'mine', authMode: 'api-key' } }, env: {},
    } as any);
    store.setAgentRuntimeRef('a1', runtimeRef);
    provider.execResponses.set('sh', { code: 0, stdout: 'playbook v1\n', stderr: '' });
    store.insertProposal({ id: 'pm1', masterAgentId: 'a1', childAgentId: 'kidX', childName: 'Kid', text: 'A lesson worth keeping around.' });
    const first = await f.inject({ method: 'POST', url: '/v1/agents/a1/proposals/pm1/resolve', headers: H, payload: { action: 'merge' } });
    expect(first.statusCode).toBe(200);
    const second = await f.inject({ method: 'POST', url: '/v1/agents/a1/proposals/pm1/resolve', headers: H, payload: { action: 'merge' } });
    expect(second.statusCode).toBe(404);
  });

  async function mergeWorld(files: Map<string, string>, opts: Parameters<typeof fakeVolume>[2] = {}) {
    const w = await world();
    const { runtimeRef } = await provisionRunning(w.provider, {
      agentId: 'a1', slug: 'mine',
      workspace: { files: {}, configPatch: { agentId: 'mine', authMode: 'api-key' } }, env: {},
    } as any);
    w.store.setAgentRuntimeRef('a1', runtimeRef);
    fakeVolume(w.provider, files, opts);
    w.store.insertProposal({ id: 'pm1', masterAgentId: 'a1', childAgentId: 'kidX', childName: 'Kid', text: 'A lesson worth keeping around.' });
    const merge = () => w.f.inject({ method: 'POST', url: '/v1/agents/a1/proposals/pm1/resolve', headers: H, payload: { action: 'merge' } });
    return { ...w, merge };
  }

  it('lets an admitted playbook write finish before reopening interrupted merges', async () => {
    const files = new Map([['AGENTS.md', '# Playbook']]);
    const w = await mergeWorld(files);
    w.store.insertProposal({ id: 'cut-off', masterAgentId: 'a1', childAgentId: 'kidY', childName: 'Kid', text: 'Earlier lesson' });
    expect(w.store.resolveProposal('a1', 'cut-off', 'merging')).toBe(true);
    const write = gate();
    const shell = w.provider.execShell.bind(w.provider);
    w.provider.execShell = async (...args) => {
      if (args[1].includes('base64 -d')) { write.reach(); await write.held; }
      return shell(...args);
    };
    const merging = Promise.resolve(w.merge());
    await write.reached;
    const stop = w.routes.stop();
    expect(w.store.listProposals('a1')).toEqual([]);
    write.open();
    expect((await merging).json()).toMatchObject({ merged: true });
    await stop;
    expect(files.get('AGENTS.md')).toContain('(proposal pm1)');
    expect(w.store.listProposals('a1').map((p) => p.id)).toEqual(['cut-off']);
  });

  it("a master playbook that cannot be read refuses the merge and keeps the proposal, never writing the lesson alone (audit #018)", async () => {
    const files = new Map([['AGENTS.md', '# Playbook\nEvery rule the copies follow.\n']]);
    const { store, provider, merge } = await mergeWorld(files, { unreadable: new Set(['AGENTS.md']) });
    const res = await merge();
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatch(/AGENTS\.md is there but could not be read\..*still waiting/);
    expect(files.get('AGENTS.md')).toBe('# Playbook\nEvery rule the copies follow.\n');
    expect(store.listProposals('a1').map((p) => p.id)).toEqual(['pm1']);
    // Readable again: the lesson is added under what was there.
    fakeVolume(provider, files);
    expect((await merge()).statusCode).toBe(200);
    expect(files.get('AGENTS.md')).toMatch(/^# Playbook\nEvery rule the copies follow\.\n\n<!-- distilled from Kid, [0-9-]+ \(proposal pm1\) -->\nA lesson worth keeping around\.\n$/);
    expect(store.listProposals('a1')).toEqual([]);
  });

  it('a merge that would take the playbook (or its setup layer) past the core-file limit is refused, nothing written (audit #019)', async () => {
    const near = 'x'.repeat(MAX_FILE_BYTES - 10);
    const files = new Map([['AGENTS.md', near]]);
    const { store, merge } = await mergeWorld(files);
    const res = await merge();
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/over 256KB.*Nothing was merged/);
    expect(files.get('AGENTS.md')).toBe(near);
    expect(store.listProposals('a1').map((p) => p.id)).toEqual(['pm1']);
    expect(store.listSnapshots('a1')).toEqual([]);
    // The live file small, the master's setup layer near the limit: refused all the same.
    files.set('AGENTS.md', '# Playbook\n');
    store.setAgentParamState('a1', {}, { agents: near });
    const layer = await merge();
    expect(layer.statusCode).toBe(400);
    expect(layer.json().error).toMatch(/setup layer would be over 256KB/);
    expect(files.get('AGENTS.md')).toBe('# Playbook\n');
    expect(store.getAgent('a1')!.paramFiles?.agents).toBe(near);
  });

  it("a master's playbook over the core-file limit already is refused with the size it may be, nothing written", async () => {
    const over = 'x'.repeat(MAX_FILE_BYTES + 1);
    const files = new Map([['AGENTS.md', over]]);
    const { store, merge } = await mergeWorld(files);
    const res = await merge();
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("The master's AGENTS.md is over 256KB — trim it before merging more.");
    expect(files.get('AGENTS.md')).toBe(over);
    expect(store.listProposals('a1').map((p) => p.id)).toEqual(['pm1']);
  });

  it('deleting a master scrubs its pending proposals', async () => {
    const { store } = await world();
    store.insertProposal({ id: 'ps1', masterAgentId: 'a1', childAgentId: 'kidY', childName: 'Kid', text: 'text' });
    store.scrubAgentResidue('a1');
    expect(store.listProposals('a1')).toHaveLength(0);
  });
});

describe('default AI source (household default for new agents)', () => {
  it('a visible default wins the silent import pick; PATCH keeps it single-select', async () => {
    const { store, f } = await world();
    store.insertAIProfile({
      id: 'p-house', ownerId: 'user-other', name: 'Household Max', vendor: 'anthropic',
      kind: 'subscription', model: 'claude-opus-4-8', secretRef: 'ai/p-house',
      shared: true, createdAt: 'now',
    } as any);
    store.setAIProfileDefault('p-house');
    const res = await f.inject({
      method: 'POST',
      url: `/v1/agents/import?values=${encodeURIComponent(JSON.stringify({ style: 'value' }))}`,
      headers: { ...H, 'content-type': 'application/octet-stream' },
      payload: TEMPLATE,
    });
    expect(res.statusCode).toBe(201);
    // importer has their OWN anthropic profile (p1), but the shared default wins
    expect(store.getAgent(res.json().id)!.aiProfileId).toBe('p-house');

    // single-select: flagging p1 clears p-house (schema-enforced too)
    const patch = await f.inject({ method: 'PATCH', url: '/v1/ai-profiles/p1', headers: H, payload: { defaultSource: true } });
    expect(patch.statusCode).toBe(200);
    expect(store.getAIProfile('p1')!.defaultSource).toBe(true);
    expect(store.getAIProfile('p-house')!.defaultSource).toBe(false);

    // clearing from the flagged profile itself
    await f.inject({ method: 'PATCH', url: '/v1/ai-profiles/p1', headers: H, payload: { defaultSource: false } });
    expect(store.getAIProfile('p1')!.defaultSource).toBe(false);
  });

  it('only the host owner may set the default — a co-tenant is refused (installation-wide flag)', async () => {
    const { store, f } = await world();
    // A second account that owns a profile but NOT the local host.
    store.insertAIProfile({
      id: 'p-co', ownerId: 'user-cotenant', name: 'Their Key', vendor: 'anthropic',
      kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p-co', createdAt: 'now',
    } as any);
    // Host owner sets a default first.
    store.setAIProfileDefault('p1');
    // The co-tenant PATCHes their OWN profile (passes the ownership check) but
    // the installation-wide flag is host-owner-only → 403, and A's default holds.
    const res = await f.inject({
      method: 'PATCH', url: '/v1/ai-profiles/p-co',
      headers: { 'x-hatchabot-owner': 'user-cotenant' }, payload: { defaultSource: true },
    });
    expect(res.statusCode).toBe(403);
    expect(store.getAIProfile('p1')!.defaultSource).toBe(true);
    expect(store.getAIProfile('p-co')!.defaultSource).toBe(false);
  });

  it('an UNSHARED default never reaches another account silently', async () => {
    const { store, f } = await world();
    store.insertAIProfile({
      id: 'p-priv', ownerId: 'user-other', name: 'Private Max', vendor: 'anthropic',
      kind: 'subscription', model: 'claude-opus-4-8', secretRef: 'ai/p-priv',
      shared: false, createdAt: 'now',
    } as any);
    store.setAIProfileDefault('p-priv');
    const res = await f.inject({
      method: 'POST',
      url: `/v1/agents/import?values=${encodeURIComponent(JSON.stringify({ style: 'value' }))}`,
      headers: { ...H, 'content-type': 'application/octet-stream' },
      payload: TEMPLATE,
    });
    expect(res.statusCode).toBe(201);
    expect(store.getAgent(res.json().id)!.aiProfileId).toBe('p1'); // own profile, not the invisible default
  });
});

describe('originals saved before links were checked (HB-1948)', () => {
  // What a link led to on v2.208.0, saved as the agent's SOUL.md: made up.
  const NOTE = 'Shed notes: the spare key hangs by the potting bench.';
  const leftOut = (name: string) => `${name} (not looked at since it was saved, and it may hold another file's text; its owner can look at it on its Personality tab, under Saved instructions, then share again)`;
  /** The template the latest Send put in the inbox. */
  const lastShare = (store: Store) => parseTemplate(store.rawDb().prepare('SELECT blob FROM agent_shares ORDER BY rowid DESC LIMIT 1').pluck().get() as Buffer);
  /** Its first build settled, then brought up on the mock provider. */
  async function up(store: Store, provider: MockProvider, id: string) {
    await until(`${id}'s first build to settle`, () => store.getAgent(id)!.state !== 'PROVISIONING');
    const a = store.getAgent(id)!;
    const { runtimeRef } = await provisionRunning(provider, { agentId: id, slug: a.slug,
      workspace: { files: {}, configPatch: { agentId: a.slug, authMode: 'api-key' } }, env: {} });
    store.setAgentRuntimeRef(id, runtimeRef);
    if (a.state === 'FAILED') store.setAgentState(id, 'PROVISIONING');
    if (store.getAgent(id)!.state !== 'RUNNING') store.setAgentState(id, 'RUNNING');
  }
  const send = async (f: Awaited<ReturnType<typeof world>>['f'], id: string) => {
    const sent = await f.inject({ method: 'POST', url: `/v1/agents/${id}/send`, headers: H, payload: { toEmail: 'reader@example.com' } });
    expect(sent.statusCode, sent.body).toBe(201);
    return sent.json() as { filesNotCopied?: string[] };
  };
  /** a1 as v2.208.0's first Apply left it: SOUL.md read through a link to a note, the note saved and hashed as the original, no mark; the link a plain file since. */
  async function legacyWorld(links = new Map<string, string>()) {
    const w = await world('garden@example.com');
    await up(w.store, w.provider, 'a1');
    w.store.setAgentParameters('a1', [STYLE]);
    const layer = { soul: NOTE, agents: 'Read {{style}}' };
    w.store.setAgentParamState('a1', { style: 'Garden' }, { ...layer, originalHashes: templateFileHashes(layer) });
    fakeVolume(w.provider, new Map([['SOUL.md', NOTE], ['AGENTS.md', 'Read Garden'], ['MEMORY.md', 'Garden diary'], ['notes.md', NOTE]]), { links });
    return w;
  }
  /** a1 set up here: its first Apply read its originals by HB-1938's rule. */
  async function masterWorld(agentsMd = 'Read {{style}}', links = new Map<string, string>()) {
    const w = await world('garden@example.com');
    await up(w.store, w.provider, 'a1');
    w.store.setAgentParameters('a1', [STYLE]);
    fakeVolume(w.provider, new Map([['SOUL.md', 'Search {{style}}'], ['AGENTS.md', agentsMd]]), { links });
    const applied = await w.f.inject({ method: 'PUT', url: '/v1/agents/a1/params', headers: H, payload: { values: { style: 'Garden' } } });
    expect(applied.statusCode, applied.body).toBe(200);
    return w;
  }

  it('Download, its scan and Send of an original saved before v2.209.0 carry neither its text nor where it came from, only the reason', async () => {
    const { store, f, routes } = await legacyWorld();
    try {
      const download = await f.inject({ url: '/v1/agents/a1/export?excludeMemory=1', headers: H });
      expect(download.statusCode, download.body).toBe(200);
      const brief = JSON.parse(decodeURIComponent(String(download.headers['x-hatchabot-personal'])));
      expect(brief.filesNotCopied).toEqual([leftOut('SOUL.md'), leftOut('AGENTS.md')]);
      const file = parseTemplate(download.rawPayload);
      expect(file.files).toEqual({});
      expect(JSON.stringify(file)).not.toMatch(/spare key|notes\.md/);
      const scan = await f.inject({ url: '/v1/agents/a1/export/scan?excludeMemory=1', headers: H });
      expect(scan.json().filesNotCopied).toEqual([leftOut('SOUL.md'), leftOut('AGENTS.md')]);
      expect((await send(f, 'a1')).filesNotCopied).toEqual([leftOut('SOUL.md'), leftOut('AGENTS.md')]);
      expect(lastShare(store).files).toEqual({});
      expect(JSON.stringify(lastShare(store))).not.toMatch(/spare key|notes\.md/);
    } finally { await routes.stop(); await f.close(); }
  });

  it("the owner's own Clone carries it, marked not looked at, so the clone's Send leaves it out too", async () => {
    const { store, f, provider, routes } = await legacyWorld();
    try {
      const clone = await f.inject({ method: 'POST', url: '/v1/agents/a1/clone', headers: H, payload: { telegram: false } });
      expect(clone.statusCode, clone.body).toBe(201);
      const id = clone.json().id as string;
      const copy = store.getAgent(id)!;
      expect(copy.paramFiles?.soul).toBe(NOTE);
      expect(copy.templateFileHashes).toMatchObject(templateFileHashes({ soul: NOTE }));
      expect(copy.templateFileHashes?.checked?.soul).toBeUndefined();
      await up(store, provider, id);
      expect((await send(f, id)).filesNotCopied).toContain(leftOut('SOUL.md'));
      expect(JSON.stringify(lastShare(store))).not.toContain('spare key');
    } finally { await routes.stop(); await f.close(); }
  });

  it("an own Clone of an agent whose SOUL.md the agent made a link to AGENTS.md takes AGENTS.md's mark: none from an original saved before, so the clone's Send leaves it out", async () => {
    const links = new Map([['SOUL.md', 'AGENTS.md']]);
    const { store, f, provider, routes } = await legacyWorld(links);
    try {
      const clone = await f.inject({ method: 'POST', url: '/v1/agents/a1/clone', headers: H, payload: { telegram: false } });
      expect(clone.statusCode, clone.body).toBe(201);
      const id = clone.json().id as string;
      const copy = store.getAgent(id)!;
      expect(copy.paramFiles?.soul).toBe('Read {{style}}');
      expect(copy.templateFileHashes?.checked?.soul).toBeUndefined();
      await up(store, provider, id);
      links.clear(); // its Send reads its own layer
      expect((await send(f, id)).filesNotCopied).toEqual([leftOut('SOUL.md'), leftOut('AGENTS.md')]);
      expect(lastShare(store).files).toEqual({});
    } finally { await routes.stop(); await f.close(); }
  });

  it("an own Clone of a master set up here, whose SOUL.md the agent made a link to AGENTS.md, marks it as AGENTS.md is: the clone's Send carries it", async () => {
    const links = new Map<string, string>();
    const { store, f, provider, routes } = await masterWorld('Read {{style}}', links);
    try {
      links.set('SOUL.md', 'AGENTS.md');
      const clone = await f.inject({ method: 'POST', url: '/v1/agents/a1/clone', headers: H, payload: { telegram: false } });
      expect(clone.statusCode, clone.body).toBe(201);
      const id = clone.json().id as string;
      expect(store.getAgent(id)!.templateFileHashes?.checked?.soul).toBe(templateFileHashes({ soul: 'Read {{style}}' }).soul);
      await up(store, provider, id);
      links.clear();
      expect((await send(f, id)).filesNotCopied).toBeUndefined();
      expect(lastShare(store).files).toEqual({ 'SOUL.md': 'Read {{style}}', 'AGENTS.md': 'Read {{style}}' });
    } finally { await routes.stop(); await f.close(); }
  });

  it('a MEMORY.md that links to an original left out is named as linking to it, not as outside the share', async () => {
    const { f, routes } = await legacyWorld(new Map([['MEMORY.md', 'SOUL.md']]));
    try {
      const download = await f.inject({ url: '/v1/agents/a1/export', headers: H });
      expect(download.statusCode, download.body).toBe(200);
      expect(JSON.parse(decodeURIComponent(String(download.headers['x-hatchabot-personal']))).filesNotCopied)
        .toEqual([leftOut('SOUL.md'), leftOut('AGENTS.md'), 'MEMORY.md (links to SOUL.md, which was left out)']);
      expect(parseTemplate(download.rawPayload).files).toEqual({});
    } finally { await routes.stop(); await f.close(); }
  });

  it('an agent set up before Hatchabot kept fingerprints of its originals is told so, not that they changed', async () => {
    const { store, f, provider, routes } = await world('garden@example.com');
    try {
      await up(store, provider, 'a1');
      store.setAgentParameters('a1', [STYLE]);
      // As v2.203.0 and earlier stored a setup: the layer, no fingerprints.
      store.setAgentParamState('a1', { style: 'Garden' }, { soul: 'Search {{style}}', agents: 'Read {{style}}' });
      fakeVolume(provider, new Map([['SOUL.md', 'Search Garden'], ['AGENTS.md', 'Read Garden']]));
      const unrecorded = (name: string) => `${name} (no record of its original from setup; to share it, set it up again on a new agent, from its template or with the file uploaded)`;
      expect((await send(f, 'a1')).filesNotCopied).toEqual([unrecorded('SOUL.md'), unrecorded('AGENTS.md')]);
      expect(lastShare(store).files).toEqual({});
    } finally { await routes.stop(); await f.close(); }
  });

  it('a plain agent with no setup still Sends its SOUL.md and AGENTS.md, and one whose SOUL.md links outside still leaves it out', async () => {
    const { store, f, provider, routes } = await world('garden@example.com');
    try {
      await up(store, provider, 'a1');
      const links = new Map<string, string>();
      fakeVolume(provider, new Map([['SOUL.md', 'Tend the beds'], ['AGENTS.md', 'Water at dawn'], ['notes.md', NOTE]]), { links });
      expect((await send(f, 'a1')).filesNotCopied).toBeUndefined();
      expect(lastShare(store).files).toEqual({ 'SOUL.md': 'Tend the beds', 'AGENTS.md': 'Water at dawn' });
      links.set('SOUL.md', 'notes.md');
      expect((await send(f, 'a1')).filesNotCopied).toEqual(['SOUL.md (link target is outside the shared files)']);
      expect(lastShare(store).files).toEqual({ 'AGENTS.md': 'Water at dawn' });
    } finally { await routes.stop(); await f.close(); }
  });

  it('an original set up here is carried by Send, which stamps it; one changed since says why it is not', async () => {
    const { store, f, routes } = await masterWorld();
    try {
      expect((await send(f, 'a1')).filesNotCopied).toBeUndefined();
      expect(lastShare(store)).toMatchObject({ files: { 'SOUL.md': 'Search {{style}}', 'AGENTS.md': 'Read {{style}}' }, originalsChecked: true });
      // The Files editor writes the layer: no longer the original setup saved (HB-1696).
      store.setAgentParamFile('a1', 'soul', 'Search {{style}} and weed');
      expect((await send(f, 'a1')).filesNotCopied).toEqual(['SOUL.md (changed since setup; no original to share)']);
      expect(lastShare(store).files).toEqual({ 'AGENTS.md': 'Read {{style}}' });
    } finally { await routes.stop(); await f.close(); }
  });

  it('a template imported from a file is carried by Send, and so is an own Clone of it', async () => {
    const { store, f, provider, routes } = await world('garden@example.com');
    try {
      fakeVolume(provider, new Map([['SOUL.md', 'A value advisor.'], ['AGENTS.md', '# A']]));
      const res = await f.inject({ method: 'POST', url: `/v1/agents/import?telegram=0&values=${encodeURIComponent(JSON.stringify({ style: 'value' }))}`,
        headers: { ...H, 'content-type': 'application/octet-stream' }, payload: TEMPLATE });
      expect(res.statusCode, res.body).toBe(201);
      const id = res.json().id as string;
      await up(store, provider, id);
      expect((await send(f, id)).filesNotCopied).toBeUndefined();
      expect(lastShare(store).files).toEqual({ 'SOUL.md': 'A {{style}} advisor.', 'AGENTS.md': '# A' });
      const clone = await f.inject({ method: 'POST', url: `/v1/agents/${id}/clone`, headers: H, payload: { telegram: false } });
      expect(clone.statusCode, clone.body).toBe(201);
      await up(store, provider, clone.json().id);
      expect((await send(f, clone.json().id)).filesNotCopied).toBeUndefined();
      expect(lastShare(store).files).toEqual({ 'SOUL.md': 'A {{style}} advisor.', 'AGENTS.md': '# A' });
    } finally { await routes.stop(); await f.close(); }
  });

  it("an own Derive and an own Clone of a master whose AGENTS.md original holds this machine's sections carry it into each copy's Send", async () => {
    const { store, f, provider, routes } = await masterWorld('Read {{style}}\n\n## Memory policy\n- shared\n');
    try {
      expect(store.getAgent('a1')!.paramFiles?.agents).toContain('## Memory policy');
      const derived = await f.inject({ method: 'POST', url: '/v1/agents/a1/derive', headers: H, payload: { name: 'Bed Two', values: { style: 'herbs' } } });
      expect(derived.statusCode, derived.body).toBe(201);
      const clone = await f.inject({ method: 'POST', url: '/v1/agents/a1/clone', headers: H, payload: { telegram: false } });
      expect(clone.statusCode, clone.body).toBe(201);
      for (const id of [derived.json().id as string, clone.json().id as string]) {
        await up(store, provider, id);
        expect((await send(f, id)).filesNotCopied).toBeUndefined();
        expect(lastShare(store).files['AGENTS.md']).toContain('Read {{style}}');
        expect(lastShare(store).files['AGENTS.md']).not.toContain('Memory policy');
      }
    } finally { await routes.stop(); await f.close(); }
  });

  /** The owner's look at a1's saved originals (step-up at the public address; here the private side). */
  const lookAt = async (f: Awaited<ReturnType<typeof world>>['f'], id = 'a1') => {
    const look = await f.inject({ url: `/v1/agents/${id}/params/originals`, headers: H });
    expect(look.statusCode, look.body).toBe(200);
    return look.json().originals as Array<{ name: string; key: 'soul' | 'agents'; text: string; sha256: string; state: string; reason?: string }>;
  };
  const confirm = (f: Awaited<ReturnType<typeof world>>['f'], body: unknown, id = 'a1') =>
    f.inject({ method: 'POST', url: `/v1/agents/${id}/params/originals`, headers: H, payload: body as object });

  it("its owner looks at the originals saved before links were checked and confirms one: Download and Send carry that one, and only it", async () => {
    const { store, f, routes } = await legacyWorld();
    try {
      const shown = await lookAt(f);
      expect(shown.map((o) => [o.name, o.text, o.state])).toEqual([['SOUL.md', NOTE, 'not-checked'], ['AGENTS.md', 'Read {{style}}', 'not-checked']]);
      // AGENTS.md is its own instructions; SOUL.md, the shed note, is not, and is left unconfirmed.
      const vouched = await confirm(f, { confirm: { agents: shown[1]!.sha256 } });
      expect(vouched.statusCode, vouched.body).toBe(200);
      expect(vouched.json().originals.map((o: { state: string }) => o.state)).toEqual(['not-checked', 'checked']);
      expect((await send(f, 'a1')).filesNotCopied).toEqual([leftOut('SOUL.md')]);
      expect(lastShare(store).files).toEqual({ 'AGENTS.md': 'Read {{style}}' });
      const download = await f.inject({ url: '/v1/agents/a1/export?excludeMemory=1', headers: H });
      expect(download.statusCode, download.body).toBe(200);
      expect(parseTemplate(download.rawPayload).files).toEqual({ 'AGENTS.md': 'Read {{style}}' });
      expect(JSON.stringify(parseTemplate(download.rawPayload))).not.toContain('spare key');
      // The fingerprints setup kept are as they were: the look wrote only its mark.
      expect(store.getAgent('a1')!.templateFileHashes).toEqual({ ...templateFileHashes({ soul: NOTE, agents: 'Read {{style}}' }), checked: { agents: shown[1]!.sha256 } });
    } finally { await routes.stop(); await f.close(); }
  });

  it('an original changed between the look and the confirm is refused, nothing marked; one changed since setup cannot be confirmed, and Send still says why', async () => {
    const { store, f, routes } = await legacyWorld();
    try {
      const shown = await lookAt(f);
      // The Files editor saved AGENTS.md's layer after the look.
      store.setAgentParamFile('a1', 'agents', 'Read {{style}} twice');
      const stale = await confirm(f, { confirm: { soul: shown[0]!.sha256, agents: shown[1]!.sha256 } });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error).toBe('AGENTS.md changed since you looked at it: look at it again. Nothing was confirmed.');
      expect(store.getAgent('a1')!.templateFileHashes?.checked).toBeUndefined();
      const again = await lookAt(f);
      expect(again[1]).toMatchObject({ text: 'Read {{style}} twice', state: 'not-verified', reason: 'changed since setup; no original to share' });
      const changed = await confirm(f, { confirm: { agents: again[1]!.sha256 } });
      expect(changed.statusCode).toBe(409);
      expect(changed.json().error).toBe('AGENTS.md: changed since setup; no original to share. Nothing was confirmed.');
      expect((await send(f, 'a1')).filesNotCopied).toEqual([leftOut('SOUL.md'), 'AGENTS.md (changed since setup; no original to share)']);
      // A body that names nothing, or no sha256, changes nothing either.
      for (const body of [{}, { confirm: {} }, { confirm: { soul: 'not-a-hash' } }]) expect((await confirm(f, body)).statusCode).toBe(400);
      expect(store.getAgent('a1')!.templateFileHashes?.checked).toBeUndefined();
    } finally { await routes.stop(); await f.close(); }
  });

  it('an original setup kept no fingerprint of is shown with why, and a look cannot make it shareable', async () => {
    const { store, f, provider, routes } = await world('garden@example.com');
    try {
      await up(store, provider, 'a1');
      store.setAgentParameters('a1', [STYLE]);
      store.setAgentParamState('a1', { style: 'Garden' }, { soul: 'Search {{style}}', agents: 'Read {{style}}' });
      fakeVolume(provider, new Map([['SOUL.md', 'Search Garden'], ['AGENTS.md', 'Read Garden']]));
      const shown = await lookAt(f);
      expect(shown.map((o) => o.state)).toEqual(['not-recorded', 'not-recorded']);
      expect(shown[0]!.reason).toBe('no record of its original from setup; to share it, set it up again on a new agent, from its template or with the file uploaded');
      expect((await confirm(f, { confirm: { soul: shown[0]!.sha256 } })).statusCode).toBe(409);
      expect((await send(f, 'a1')).filesNotCopied).toHaveLength(2);
      expect(lastShare(store).files).toEqual({});
    } finally { await routes.stop(); await f.close(); }
  });

  it('a share accepted is checked only when the app that sent it stamped it: one from an older app is not, and its Send leaves the files out', async () => {
    const { store, f, provider, routes } = await world('garden@example.com');
    try {
      const stamped = gzipSync(JSON.stringify({ ...parseTemplate(TEMPLATE), originalsChecked: true }));
      const training = templateFileHashes({ soul: 'A {{style}} advisor.', agents: '# A' });
      const ids: Record<string, string> = {};
      for (const [id, blob] of [['older', TEMPLATE], ['stamped', stamped]] as const) {
        store.insertShare({ id, fromOwner: 'user-other', toEmail: 'garden@example.com', toOwner: OWNER, agentName: 'Stock Watcher', blob, createdAt: 'now' });
        const accepted = await f.inject({ method: 'POST', url: `/v1/inbox/${id}/accept`, headers: H, payload: { name: `From ${id}`, values: { style: 'growth' } } });
        expect(accepted.statusCode, accepted.body).toBe(201);
        ids[id] = accepted.json().id;
      }
      expect(store.getAgent(ids.stamped!)!.templateFileHashes).toEqual({ ...training, checked: training });
      expect(store.getAgent(ids.older!)!.templateFileHashes).toMatchObject(training);
      expect(store.getAgent(ids.older!)!.templateFileHashes?.checked ?? {}).toEqual({});
      fakeVolume(provider, new Map([['SOUL.md', 'A growth advisor.'], ['AGENTS.md', '# A']]));
      await up(store, provider, ids.older!);
      expect((await send(f, ids.older!)).filesNotCopied).toEqual([leftOut('SOUL.md'), leftOut('AGENTS.md')]);
    } finally { await routes.stop(); await f.close(); }
  });
});
