import { onShell } from './helpers/modelCommands.js';
import { provisionRunning } from './helpers/provisionRunning.js';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { gzipSync } from 'node:zlib';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { checkedFileHashes, exportTemplate, importTemplate, NOT_CHECKED_REASON, originalState, parseTemplate, resolveParamValues } from '../src/orchestrator/transfer/template.js';
import { templateFileHashes, TemplateParamSchema } from '../src/domain/templateParams.js';
import { buildWorkspaceSeed } from '../src/openclaw/workspace.js';

/**
 * A template is a SHAREABLE copy: trained files, no identity. These tests pin
 * the two guarantees that make it safe to email — nothing identifying leaves in
 * the file, and importing stands up a FRESH agent (own owner, no members, seeded
 * with the trained SOUL/AGENTS, fresh memory).
 */

async function world() {
  const store = new Store(new Database(':memory:'));
  const provider = new MockProvider();
  store.insertHost({ id: 'h1', ownerId: 'owner-a', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'pa', ownerId: 'owner-a', name: 'A-AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/pa', createdAt: 'now' });
  store.insertAIProfile({ id: 'pb', ownerId: 'owner-b', name: 'B-AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/pb', createdAt: 'now' });
  const { runtimeRef } = await provisionRunning(provider, {
    agentId: 'a1', slug: 'advisor', workspace: { files: {}, configPatch: { agentId: 'advisor', authMode: 'api-key' } }, env: {},
  } as any);
  store.insertAgent({ id: 'a1', ownerId: 'owner-a', name: 'Advisor', slug: 'advisor', state: 'RUNNING', aiProfileId: 'pa', hostId: 'h1', runtimeRef, persona: 'a wise advisor', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
  // A member (the exporter's family) and a data source + env var it uses.
  store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'owner-a', role: 'owner', status: 'active' });
  store.insertMembership({ id: 'm2', agentId: 'a1', userId: 'family-1', role: 'user', status: 'active', channelUserId: '555111' });
  store.insertDataSource({ id: 'ds1', agentId: 'a1', kind: 'git', access: 'ro', mountName: 'defs', repoUrl: 'git@github.com:o/defs.git', secretRef: 'data-source/ds1', pubKey: 'k', createdAt: 'now' });
  store.insertAgentEnv({ id: 'e1', agentId: 'a1', name: 'MARKETDATA_API_KEY', secretRef: 'agent-env/e1', createdAt: 'now' });
  provider.execResponses.set('sh', { code: 0, stdout: '# TRAINED CONTENT', stderr: '' });
  return { store, provider };
}

describe('template export retains its authorized source (HB-0720)', () => {
  it.each(['owner', 'runtime', 'host', 'deletion'])('refuses private contents after its %s changes during a read', async (change) => {
    const { store, provider } = await world();
    const exec = provider.execShell.bind(provider);
    provider.execShell = async (ref, script, options) => {
      const result = await exec(ref, script, options);
      if (change === 'owner') (store as unknown as { db: Database.Database }).db.prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('owner-b', 'a1');
      if (change === 'runtime') store.setAgentRuntimeRef('a1', 'replacement');
      if (change === 'host') store.setAgentHost('a1', 'other-host');
      if (change === 'deletion') store.setAgentState('a1', 'DELETING');
      return result;
    };
    await expect(exportTemplate({ store, provider }, 'a1')).rejects.toThrow('changed while');
    expect(provider.execLog.filter((a) => a[0] === 'sh')).toHaveLength(1);
    expect(provider.execLog.some((a) => a[0] === 'cron')).toBe(false);
  });

  it('uses the shared version of a link target, including its managed-section filter (HB-1938)', async () => {
    const { store, provider } = await world();
    onShell(provider, async (_ref, script) => {
      if (script.includes('/SOUL.md"')) return { code: 4, stdout: 'AGENTS.md', stderr: '' };
      if (script.includes('/AGENTS.md"')) return { code: 0, stdout: 'Garden rules\n\n## Installing tools (managed by AgentClaw)\nLocal notes\n', stderr: '' };
      return { code: 4, stdout: 'draft.md', stderr: '' };
    });
    const made = await exportTemplate({ store, provider }, 'a1');
    const copy = parseTemplate(made.data);
    expect(copy.files['SOUL.md']).toBe(copy.files['AGENTS.md']);
    expect(copy.files['SOUL.md']).toContain('Garden rules');
    expect(copy.files['SOUL.md']).not.toContain('Local notes');
    expect(copy.files).not.toHaveProperty('MEMORY.md');
    expect(copy.filesNotCopied).toEqual(['MEMORY.md (link target is outside the shared files)']);
  });

  it('checks again after the final scheduled-task read before returning a template', async () => {
    const { store, provider } = await world();
    const exec = provider.exec.bind(provider);
    provider.exec = async (ref, args, options) => {
      const result = await exec(ref, args, options);
      if (args[0] === 'cron') store.setAgentRuntimeRef('a1', 'replacement');
      return result;
    };
    await expect(exportTemplate({ store, provider }, 'a1')).rejects.toThrow('changed while');
  });
});

describe('importTemplate: what the 2026-10-23 review found', () => {
  it('a template whose filled files would pass the core-file limit is refused before anything is made (R16)', async () => {
    const { store, provider } = await world();
    const data = gzipSync(JSON.stringify({
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Expanded', persona: '', sharedMemory: false },
      files: { 'SOUL.md': '{{value}}'.repeat(1000) }, ai: { vendor: 'anthropic' },
      parameters: [{ key: 'value', label: 'Value', type: 'text', required: true, target: 'soul' }],
    }));
    // A 9 KB template; a 2,000-character answer renders it to 2 MB.
    expect(() => importTemplate({ store, provider }, data, { ownerId: 'owner-a', values: { value: 'x'.repeat(2000) } }))
      .toThrow(/SOUL\.md would be over 256 KB/);
    expect(store.listAgents('owner-a').map((a) => a.name)).toEqual(['Advisor']);
    const { agent } = importTemplate({ store, provider }, data, { ownerId: 'owner-a', values: { value: 'x' } });
    expect(store.getAgentSeed(agent.id)['SOUL.md']).toBe('x'.repeat(1000));
  });
});

describe('importTemplate: a description filled past the backup limit (HB-0309)', () => {
  it('is refused before anything is made', async () => {
    const { store, provider } = await world();
    const data = gzipSync(JSON.stringify({
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Long description', persona: '{{topic}} '.repeat(5) }, files: {}, ai: { vendor: 'anthropic' },
      parameters: [{ key: 'topic', label: 'Topic', type: 'text', required: true, target: 'soul' }],
    }));
    expect(() => importTemplate({ store, provider }, data, { ownerId: 'owner-a', values: { topic: 'x'.repeat(2000) } }))
      .toThrow(/the description would be over 8,000 characters/);
    expect(store.listAgents('owner-a').map((a) => a.name)).toEqual(['Advisor']);
    const { agent } = importTemplate({ store, provider }, data, { ownerId: 'owner-a', values: { topic: 'x'.repeat(1500) } });
    expect(agent.persona).toHaveLength(7505);
  });
});

describe('curated choices in templates and clones', () => {
  it.each([undefined, [], ['gog', 'hatchabot-writing']])('carries %j without carrying customized skill files', async (selection) => {
    const { store, provider } = await world();
    if (selection !== undefined) store.setAgentCuratedSkills('a1', selection);
    const { data } = await exportTemplate({ store, provider }, 'a1');
    const manifest = parseTemplate(data);
    expect(manifest.agent.curatedSkills).toEqual(selection);
    expect(Object.keys(manifest.files).some((p) => p.startsWith('skills/'))).toBe(false);
    const { agent } = importTemplate({ store, provider }, data, { ownerId: 'owner-b', name: 'Copy' });
    expect(store.getAgent(agent.id)!.curatedSkills).toEqual(selection);
    expect(store.getAgent(agent.id)!.appliedCuratedSkills).toBeUndefined();
  });

  it('refuses unreviewed skill IDs in a template before creating a copy', async () => {
    const { store, provider } = await world();
    const { data } = await exportTemplate({ store, provider }, 'a1');
    const manifest = parseTemplate(data);
    manifest.agent.curatedSkills = ['../arbitrary'];
    expect(() => importTemplate({ store, provider }, gzipSync(JSON.stringify(manifest)), { ownerId: 'owner-b' })).toThrow();
    expect(store.listAgents('owner-b')).toEqual([]);
  });
});

describe('exportTemplate', () => {
  it('captures the trained files + needs, and leaks NO identity', async () => {
    const { store, provider } = await world();
    const { filename, data } = await exportTemplate({ store, provider }, 'a1');
    const m = parseTemplate(data);
    expect(filename).toMatch(/\.template\.hatchabot$/);
    expect(m.format).toBe('hatchabot-template');
    expect(m.files['SOUL.md']).toContain('TRAINED');
    expect(m.files['AGENTS.md']).toContain('TRAINED');
    expect(m.ai.vendor).toBe('anthropic');
    expect(m.dataNeeds).toEqual([{ kind: 'git', access: 'ro', mountName: 'defs', repoUrl: 'git@github.com:o/defs.git' }]);
    expect(m.envNeeds).toEqual(['MARKETDATA_API_KEY']);
    // Memory travels by default (a faithful copy)…
    expect(m.files['MEMORY.md']).toContain('TRAINED');
    // …but no bot token, members, Telegram IDs, or conversation history do.
    const raw = JSON.stringify(m);
    for (const leak of ['botToken', 'channel', 'memberships', 'family-1', '555111']) {
      expect(raw).not.toContain(leak);
    }
  });

  it("the owner's sections leave the export even where the agent's code fences do not balance (HB-0520 review)", async () => {
    const { store, provider } = await world();
    const agentsMd = [
      '# My instructions',
      '```bash',
      'an example I never closed',
      '````',
      '## About the operator',
      'Pat Example, pat@example.com, on Example Street.',
      '````',
      'Important text of mine at the end',
      // From here the other way round: the stricter reading takes these as real.
      '```',
      '## About the operator',
      'A second copy: Pat Example again.',
      '',
      '## Data sources',
      '- `/data/example-family-photos` — folder',
      '',
      '## Notes',
      'Mine to keep',
      '',
    ].join('\n');
    provider.execResponses.set('sh', { code: 0, stdout: agentsMd, stderr: '' });
    const m = parseTemplate((await exportTemplate({ store, provider }, 'a1')).data);
    const out = m.files['AGENTS.md']!;
    for (const leak of ['Pat Example', 'pat@example.com', 'example-family-photos', '## About the operator', '## Data sources']) expect(out).not.toContain(leak);
    for (const kept of ['an example I never closed', 'Important text of mine at the end', 'Mine to keep']) expect(out).toContain(kept);
  });

  it('writes sharedMemory as a constant true for older importers, and imports a file without it (HB-0094)', async () => {
    const { store, provider } = await world(); // its agent is stored as "private", as before v2.107.0
    const { data } = await exportTemplate({ store, provider }, 'a1');
    const m = parseTemplate(data);
    expect(m.agent.sharedMemory).toBe(true);
    const { sharedMemory: _, ...agent } = m.agent;
    const made = importTemplate({ store, provider }, gzipSync(JSON.stringify({ ...m, agent })), { ownerId: 'owner-b' });
    expect(store.getAgent(made.agent.id)!.sharedMemory).toBe(true);
  });

  it('excludeMemory leaves MEMORY.md out', async () => {
    const { store, provider } = await world();
    const { data } = await exportTemplate({ store, provider }, 'a1', { includeMemory: false });
    const m = parseTemplate(data);
    expect(m.files['SOUL.md']).toBeDefined();
    expect(m.files['MEMORY.md']).toBeUndefined();
  });

  it('a quiet task travels quiet; an announcing one says nothing, as before (2026-10-10)', async () => {
    const { store, provider } = await world();
    provider.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [
      { id: 'j1', name: 'Quiet check', enabled: true, schedule: { kind: 'every', everyMs: 900000 }, payload: { kind: 'agentTurn', message: 'Check the inbox.' }, delivery: { mode: 'none' } },
      { id: 'j2', name: 'Morning brief', enabled: true, schedule: { kind: 'cron', expr: '0 8 * * *' }, payload: { kind: 'agentTurn', message: 'Post the brief.' }, delivery: { mode: 'announce', channel: 'telegram', to: '1' } },
    ] }) });
    const m = parseTemplate((await exportTemplate({ store, provider }, 'a1')).data);
    expect(m.schedules).toEqual([
      { name: 'Quiet check', message: 'Check the inbox.', everyMs: 900000, announce: false },
      { name: 'Morning brief', message: 'Post the brief.', cron: '0 8 * * *' },
    ]);
  });

  it('refuses to export a stopped agent', async () => {
    const { store, provider } = await world();
    store.setAgentState('a1', 'STOPPED');
    await expect(exportTemplate({ store, provider }, 'a1')).rejects.toThrow(/Start the agent/);
  });
});

describe('importTemplate', () => {
  it('stands up a FRESH agent: new owner, no members, seeded trained files, needs listed', async () => {
    const { store, provider } = await world();
    const { data } = await exportTemplate({ store, provider }, 'a1');

    const { agent, needs } = importTemplate({ store, provider }, data, { ownerId: 'owner-b' });
    expect(agent.id).not.toBe('a1');
    expect(agent.ownerId).toBe('owner-b');
    expect(agent.state).toBe('PROVISIONING');
    expect(agent.aiProfileId).toBe('pb'); // the importer's OWN profile
    // No members carried — only the importer's owner seat.
    expect(store.listMemberships(agent.id).filter((mm) => mm.role !== 'owner')).toHaveLength(0);
    // Needs surfaced for the importer to wire up.
    expect(needs.envVars).toEqual(['MARKETDATA_API_KEY']);
    expect(needs.dataSources).toHaveLength(1);

    // The trained files (incl. memory, by default) are staged to seed at first
    // provision — a faithful copy of the parent.
    const seed = store.getAgentSeed(agent.id);
    expect(seed['SOUL.md']).toContain('TRAINED');
    expect(seed['MEMORY.md']).toContain('TRAINED');
    const files = buildWorkspaceSeed({ agentName: agent.name, slug: agent.slug, persona: '', sharedMemory: false, seedFiles: seed });
    expect(files['SOUL.md']).toContain('TRAINED');
    expect(files['MEMORY.md']).toContain('TRAINED');
  });

  it('an excluded-memory template seeds a FRESH MEMORY.md', () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p', createdAt: 'now' });
    // Hand-craft a memory-less template.
    const { gzipSync } = require('node:zlib');
    const manifest = { format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Bare', persona: 'p', sharedMemory: false },
      files: { 'SOUL.md': '# SOUL', 'AGENTS.md': '# AGENTS' }, ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [] };
    const { agent } = importTemplate({ store, provider: new MockProvider() }, gzipSync(Buffer.from(JSON.stringify(manifest))), { ownerId: 'o' });
    const files = buildWorkspaceSeed({ agentName: agent.name, slug: agent.slug, persona: '', sharedMemory: false, seedFiles: store.getAgentSeed(agent.id) });
    expect(files['MEMORY.md']).toMatch(/Memory/); // generated default, not carried
  });

  it('rejects a non-template / corrupt file', () => {
    const { store, provider } = { store: new Store(new Database(':memory:')), provider: new MockProvider() };
    expect(() => importTemplate({ store, provider }, Buffer.from('not a template'), { ownerId: 'o' })).toThrow();
  });
});

describe('template parameters (sharing Phase 2a)', () => {
  const { gzipSync } = require('node:zlib');
  const mk = (extra: Record<string, unknown> = {}) => gzipSync(Buffer.from(JSON.stringify({
    format: 'hatchabot-template', version: 1, exportedAt: 'now',
    agent: { name: 'Stock Watcher', persona: 'advises with {{style}} discipline', sharedMemory: false },
    files: {
      'SOUL.md': 'You advise with a {{style}} philosophy and {{risk}} risk appetite.',
      'AGENTS.md': 'Report to {{ style }} standards.', // spaced placeholder form
    },
    ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [],
    parameters: [
      { key: 'style', label: 'Investment style', required: true, type: 'choice',
        options: ['value', 'growth', 'index'], target: 'soul' },
      { key: 'risk', label: 'Risk tolerance', required: false, type: 'text',
        default: 'moderate', target: 'soul' },
    ],
    ...extra,
  })));
  const freshStore = () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p', createdAt: 'now' });
    return store;
  };

  it('substitutes values into SOUL/AGENTS and persona; defaults fill the rest', () => {
    const store = freshStore();
    const { agent } = importTemplate({ store, provider: new MockProvider() }, mk(), {
      ownerId: 'o', values: { style: 'value' },
    });
    const seed = store.getAgentSeed(agent.id);
    expect(seed['SOUL.md']).toBe('You advise with a value philosophy and moderate risk appetite.');
    expect(seed['AGENTS.md']).toBe('Report to value standards.'); // {{ spaced }} form works
    expect(agent.persona).toBe('advises with value discipline');
  });

  it('refuses a missing required value BEFORE creating anything, naming the field', () => {
    const store = freshStore();
    expect(() => importTemplate({ store, provider: new MockProvider() }, mk(), { ownerId: 'o' }))
      .toThrow(/Investment style/);
    // nothing half-made
    expect(store.listAgents('o')).toHaveLength(0);
  });

  it('refuses a choice value outside the options', () => {
    const store = freshStore();
    expect(() => importTemplate({ store, provider: new MockProvider() }, mk(), {
      ownerId: 'o', values: { style: 'yolo' },
    })).toThrow(/must be one of/);
  });

  it('multichoice accepts a comma-separated subset, normalizes it, and refuses strays', () => {
    const multi = mk({
      parameters: [
        { key: 'style', label: 'Trading styles', required: true, type: 'multichoice',
          options: ['buy-and-hold', 'swing', 'momentum'], target: 'soul' },
        { key: 'risk', label: 'Risk tolerance', required: false, type: 'text', default: 'moderate', target: 'soul' },
      ],
    });
    const store = freshStore();
    const { agent } = importTemplate({ store, provider: new MockProvider() }, multi, {
      ownerId: 'o', values: { style: 'buy-and-hold,  swing' }, // sloppy spacing in, prose out
    });
    expect(store.getAgentSeed(agent.id)['SOUL.md'])
      .toBe('You advise with a buy-and-hold, swing philosophy and moderate risk appetite.');
    expect(() => importTemplate({ store: freshStore(), provider: new MockProvider() }, multi, {
      ownerId: 'o', values: { style: 'swing, yolo' },
    })).toThrow(/allows only/);
  });

  it('declaration-time refinements: choice needs options; multichoice options may not contain commas', () => {
    const base = { key: 'k', label: 'K', required: false, target: 'soul' as const };
    expect(TemplateParamSchema.safeParse({ ...base, type: 'choice' }).success).toBe(false);
    expect(TemplateParamSchema.safeParse({ ...base, type: 'multichoice', options: ['stocks, ETFs'] }).success).toBe(false);
    expect(TemplateParamSchema.safeParse({ ...base, type: 'multichoice', options: ['stocks', 'ETFs'] }).success).toBe(true);
    expect(TemplateParamSchema.safeParse({ ...base, type: 'text' }).success).toBe(true); // options stay optional elsewhere
  });

  it('a template with no parameters imports exactly as before', () => {
    const store = freshStore();
    const { agent } = importTemplate({ store, provider: new MockProvider() }, mk({ parameters: [] }), {
      ownerId: 'o', values: undefined,
    });
    // placeholders left verbatim — no declared fields means no substitution
    expect(store.getAgentSeed(agent.id)['SOUL.md']).toContain('{{style}}');
  });

  it('export carries declared params AND auto-derives undeclared {{placeholders}}', async () => {
    const store = new Store(new Database(':memory:'));
    const provider = new MockProvider();
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p', createdAt: 'now' });
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'adv', workspace: { files: {}, configPatch: { agentId: 'adv', authMode: 'api-key' } }, env: {} } as any);
    store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Adv', slug: 'adv', state: 'RUNNING', aiProfileId: 'p', hostId: 'h1', runtimeRef, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    store.setAgentParameters('a1', [
      { key: 'style', label: 'Investment style', required: true, type: 'choice', options: ['value', 'growth'], target: 'soul' },
    ]);
    // The trained files hand-write an UNDECLARED placeholder too.
    provider.execResponses.set('sh', { code: 0, stdout: 'Serve {{style}} clients from {{home_city}}.', stderr: '' });

    const { data } = await exportTemplate({ store, provider }, 'a1');
    const m = parseTemplate(data);
    expect(m.parameters.map((p) => p.key)).toEqual(['style', 'home_city']);
    // declared field survives verbatim; derived one is a required text field
    expect(m.parameters[0]).toMatchObject({ label: 'Investment style', type: 'choice' });
    expect(m.parameters[1]).toMatchObject({ label: 'home city', required: true, type: 'text' });
  });
});

describe('an export says what it cannot carry (workflow audit, 2026-10-10)', () => {
  const job = (i: number, extra: Record<string, unknown> = {}) => ({
    id: `j${i}`, name: `Task ${i}`, enabled: true, schedule: { kind: 'cron', expr: '0 8 * * *' },
    payload: { kind: 'agentTurn', message: `Do thing ${i}.` }, ...extra,
  });
  const cronList = (jobs: unknown[]) => ({ code: 0, stderr: '', stdout: JSON.stringify({ jobs }) });

  it('a SOUL.md or AGENTS.md that is there but cannot be read stops the export (#119)', async () => {
    const { store, provider } = await world();
    provider.execResponses.set('sh', { code: 3, stdout: '', stderr: '' });
    await expect(exportTemplate({ store, provider }, 'a1')).rejects.toThrow(/SOUL\.md is there but could not be read — nothing was exported/);
    provider.execResponses.set('sh', { code: 1, stdout: '', stderr: 'container is not running' });
    await expect(exportTemplate({ store, provider }, 'a1')).rejects.toThrow(/Couldn't read SOUL\.md/);
  });

  it('a task list that cannot be read stops the export instead of sending none (#81)', async () => {
    const { store, provider } = await world();
    provider.execResponses.set('cron list', { code: 1, stdout: '', stderr: 'gateway not ready' });
    await expect(exportTemplate({ store, provider }, 'a1')).rejects.toThrow(/Couldn't read its scheduled tasks/);
  });

  it("OpenClaw's own tasks stay behind (#82)", async () => {
    const { store, provider } = await world();
    provider.execResponses.set('cron list', cronList([job(1), job(2, { declarationKey: 'memory-dreaming' })]));
    const m = parseTemplate((await exportTemplate({ store, provider }, 'a1')).data);
    expect(m.schedules?.map((s) => s.name)).toEqual(['Task 1']);
  });

  it('more tasks than a template holds is refused, not cut to twelve (#102)', async () => {
    const { store, provider } = await world();
    provider.execResponses.set('cron list', cronList(Array.from({ length: 13 }, (_, i) => job(i))));
    await expect(exportTemplate({ store, provider }, 'a1')).rejects.toThrow(/13 scheduled tasks switched on; a template carries at most 12/);
    // Switched-off ones do not count.
    provider.execResponses.set('cron list', cronList(Array.from({ length: 13 }, (_, i) => job(i, i === 0 ? { enabled: false } : {}))));
    expect(parseTemplate((await exportTemplate({ store, provider }, 'a1')).data).schedules).toHaveLength(12);
  });

  it('a task message longer than a template carries is refused by name, not cut to fit (review, 2026-10-22)', async () => {
    const { store, provider } = await world();
    provider.execResponses.set('cron list', cronList([job(1), job(2, { payload: { kind: 'agentTurn', message: 'x'.repeat(4001) } })]));
    await expect(exportTemplate({ store, provider }, 'a1')).rejects.toThrow(/The scheduled task “Task 2” has a message longer than the 4,000 characters/);
    provider.execResponses.set('cron list', cronList([job(1, { payload: { kind: 'agentTurn', message: 'y'.repeat(4000) } })]));
    expect(parseTemplate((await exportTemplate({ store, provider }, 'a1')).data).schedules![0]!.message).toHaveLength(4000);
  });

  it('task names and setup-field labels and options are scanned for personal data too (review, 2026-10-22)', async () => {
    const { store, provider } = await world();
    store.setAgentParameters('a1', [{ key: 'who', label: 'Write to jordan@example.org', required: false, type: 'choice', options: ['sam@example.org', 'none'], target: 'soul' }]);
    provider.execResponses.set('sh', { code: 0, stdout: 'Hello {{who}}.', stderr: '' });
    provider.execResponses.set('cron list', cronList([job(1, { name: 'Mail riley@example.com' })]));
    const { personal } = await exportTemplate({ store, provider }, 'a1');
    expect(personal.emails).toBe(3);
  });

  it('more {{placeholders}} than a template holds is refused, naming the ones past the limit (#172)', async () => {
    const { store, provider } = await world();
    const keys = Array.from({ length: 25 }, (_, i) => `field_${i}`);
    provider.execResponses.set('sh', { code: 0, stdout: keys.map((k) => `{{${k}}}`).join(' '), stderr: '' });
    await expect(exportTemplate({ store, provider }, 'a1')).rejects.toThrow(/25 setup fields; a template carries at most 24.*\{\{field_24\}\}/);
  });

  it("a configured copy shares its placeholders, not the values filled in here (#164)", async () => {
    const { store, provider } = await world();
    store.setAgentParameters('a1', [{ key: 'style', label: 'Style', required: true, type: 'choice', options: ['calm', 'brisk'], target: 'soul' }]);
    // The live files are rendered with this agent's own answer…
    provider.execResponses.set('sh', { code: 0, stdout: 'A calm advisor.', stderr: '' });
    // …the layer keeps the placeholders (and, from a master's first edit, the managed sections),
    // checked as a first Apply or an import since v2.209.0 marks it (HB-1948).
    const layer = { soul: 'A {{style}} advisor.', agents: 'Answer in a {{style}} voice.\n\n## Memory policy\n- shared\n', persona: 'a {{style}} one' };
    store.setAgentParamState('a1', { style: 'calm' }, { ...layer, originalHashes: checkedFileHashes(layer) }, layer.persona);
    const { data } = await exportTemplate({ store, provider }, 'a1', { includeMemory: false });
    const m = parseTemplate(data);
    expect(m.files['SOUL.md']).toBe('A {{style}} advisor.');
    expect(m.files['AGENTS.md']).not.toContain('Memory policy');
    expect(m.agent.persona).toBe('a {{style}} one');
    const { agent } = importTemplate({ store, provider }, data, { ownerId: 'owner-b', name: 'Brisk one', values: { style: 'brisk' } });
    expect(store.getAgentSeed(agent.id)['SOUL.md']).toBe('A brisk advisor.');
    expect(agent.persona).toBe('a brisk one');
  });

  it('a configured copy whose AGENTS.md was changed outside the Files editor says so: the copy carries the layer without it (HB-0117)', async () => {
    const { store, provider } = await world();
    store.setAgentParameters('a1', [{ key: 'style', label: 'Style', required: true, type: 'choice', options: ['calm', 'brisk'], target: 'soul' }]);
    const layer = { soul: 'A {{style}} advisor.', agents: 'Answer in a {{style}} voice.\n' };
    store.setAgentParamState('a1', { style: 'calm' }, { ...layer, originalHashes: checkedFileHashes(layer) });
    const live: Record<string, string> = {
      'SOUL.md': 'A calm advisor.',
      // What the layer renders, plus what Hatchabot writes for this machine and some spacing: not an edit.
      'AGENTS.md': 'Answer in a calm voice.  \n\n\n## Memory budget\n- 4g\n\n## Scheduled results\n- web chat\n',
    };
    const shell = provider.execShell.bind(provider);
    provider.execShell = async (ref: string, script: string, opts?: any) => {
      const name = /\/agent\/([A-Z]+\.md)/.exec(script)?.[1];
      if ((script.startsWith('head -c') || script.startsWith('node - ')) && name) return { code: 0, stdout: live[name] ?? '', stderr: '' };
      return shell(ref, script, opts);
    };
    expect((await exportTemplate({ store, provider }, 'a1', { includeMemory: false })).edited).toEqual([]);
    // The agent added a rule to its own AGENTS.md in its console.
    live['AGENTS.md'] = 'Answer in a calm voice.\nNever book before 9am.\n\n## Memory budget\n- 4g\n';
    const out = await exportTemplate({ store, provider }, 'a1', { includeMemory: false });
    expect(out.edited).toEqual(['AGENTS.md']);
    // Still the layer, placeholders and all (#164).
    expect(parseTemplate(out.data).files['AGENTS.md']).toBe('Answer in a {{style}} voice.\n');
    // A code fence above that does not close the way it opens: the "Scheduled results" Hatchabot wrote is still not an edit (ninth review).
    const fenced = { ...layer, agents: 'Answer in a {{style}} voice.\n```bash\nls\n````\n' };
    store.setAgentParamState('a1', { style: 'calm' }, { ...fenced, originalHashes: checkedFileHashes(fenced) });
    live['AGENTS.md'] = 'Answer in a calm voice.\n```bash\nls\n````\n\n## Scheduled results\n- web chat\n';
    expect((await exportTemplate({ store, provider }, 'a1', { includeMemory: false })).edited).toEqual([]);
    // Removing the last declaration preserves the verified layer.
    store.setAgentParameters('a1', null);
    expect((await exportTemplate({ store, provider }, 'a1', { includeMemory: false })).edited).toEqual([]);
  });
});

describe("a saved original's checked mark under every write, an older release's too (HB-1948)", () => {
  it('each write keeps the mark, drops it or moves off its text: none vouches for other text, and Download and Send go by it', async () => {
    const { store, provider } = await world();
    store.setAgentParameters('a1', [{ key: 'style', label: 'Style', required: true, type: 'choice', options: ['calm', 'brisk'], target: 'soul' }]);
    const layer = { soul: 'A {{style}} advisor.', agents: 'Answer in a {{style}} voice.\n' };
    const states = () => {
      const a = store.getAgent('a1')!;
      return { soul: originalState(a, 'soul'), agents: originalState(a, 'agents') };
    };
    const share = async () => {
      const out = await exportTemplate({ store, provider }, 'a1', { includeMemory: false });
      return { files: Object.keys(parseTemplate(out.data).files), filesNotCopied: out.filesNotCopied };
    };
    // A first Apply or an import here: both checked, both shared.
    store.setAgentParamState('a1', { style: 'calm' }, { ...layer, originalHashes: checkedFileHashes(layer) });
    expect(states()).toEqual({ soul: 'checked', agents: 'checked' });
    expect(await share()).toEqual({ files: ['SOUL.md', 'AGENTS.md'], filesNotCopied: undefined });
    // The values-only write, and a snapshot restore's (files, no fingerprints): the store keeps the map.
    store.setAgentParamState('a1', { style: 'brisk' });
    store.setAgentParamState('a1', { style: 'brisk' }, { ...layer });
    expect(states()).toEqual({ soul: 'checked', agents: 'checked' });
    // The Files editor writes one file of the layer: other text is not the checked one; the same text back is.
    store.setAgentParamFile('a1', 'soul', 'A {{style}} gardener.');
    expect(states().soul).toBe('not-verified');
    store.setAgentParamFile('a1', 'soul', layer.soul);
    expect(states().soul).toBe('checked');
    // A push from v2.209.0 or v2.210.0 spreads the child's map and replaces one fingerprint:
    // the mark it keeps names the text before, so the pushed text is not checked.
    const pushed = { ...layer, soul: 'A {{style}} planner.' };
    store.setAgentParamState('a1', { style: 'brisk' }, { ...pushed, originalHashes: { ...store.getAgent('a1')!.templateFileHashes, soul: templateFileHashes(pushed).soul } });
    expect(states()).toEqual({ soul: 'not-checked', agents: 'checked' });
    expect(await share()).toEqual({ files: ['AGENTS.md'], filesNotCopied: [`SOUL.md (${NOT_CHECKED_REASON})`] });
    // Their first Apply and import write fingerprints alone, and their restore's reader strips the mark.
    store.setAgentParamState('a1', { style: 'calm' }, { ...layer, originalHashes: templateFileHashes(layer) });
    expect(states()).toEqual({ soul: 'not-checked', agents: 'not-checked' });
    expect((await share()).files).toEqual([]);
    // Their own Clone and Derive likewise (an export's fingerprints, no mark): carried, not checked.
    const { agent } = importTemplate({ store, provider }, parseTemplate((await exportTemplate({ store, provider }, 'a1', { copyForOwner: 'owner-a' })).data),
      { ownerId: 'owner-a', name: 'Older copy', originalHashes: templateFileHashes(layer), values: { style: 'calm' } });
    expect({ soul: originalState(agent, 'soul'), agents: originalState(agent, 'agents') }).toEqual({ soul: 'not-checked', agents: 'not-checked' });
  });
});

describe('setup-field answers and declarations (workflow audit, 2026-10-10)', () => {
  const { gzipSync } = require('node:zlib');
  const field = (extra: Record<string, unknown>) => ({ key: 'k', label: 'K', required: true, type: 'text', target: 'soul', ...extra });

  it('a template with two fields of one key is refused (#168)', () => {
    const t = (parameters: unknown[]) => gzipSync(Buffer.from(JSON.stringify({
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Twins', persona: '', sharedMemory: false }, files: { 'SOUL.md': '{{k}}' },
      ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [], parameters,
    })));
    expect(() => parseTemplate(t([field({}), field({ label: 'K again', target: 'env' })]))).toThrow(/malformed/);
    expect(parseTemplate(t([field({})])).parameters).toHaveLength(1);
  });

  it('an option with spaces around it can be picked (#169)', () => {
    const parsed = TemplateParamSchema.safeParse(field({ type: 'multichoice', options: [' daily', 'weekly '] }));
    expect(parsed.success && parsed.data.options).toEqual(['daily', 'weekly']);
    // A field stored before declarations were trimmed still resolves.
    const stored = [field({ type: 'multichoice', options: [' daily', 'weekly '] }), field({ key: 'c', type: 'choice', options: [' one '] })] as any;
    expect(resolveParamValues(stored, { k: 'daily, weekly', c: 'one' })).toEqual({ k: 'daily, weekly', c: 'one' });
  });

  it('a yes/no answer must be a yes or a no (#83)', () => {
    const p = [field({ type: 'boolean' })] as any;
    expect(() => resolveParamValues(p, { k: 'tru' })).toThrow(/"K" must be yes or no/);
    expect(resolveParamValues(p, { k: 'Yes' })).toEqual({ k: 'true' });
    expect(resolveParamValues(p, { k: 'off' })).toEqual({ k: 'false' });
    expect(resolveParamValues(p, { k: 'false' })).toEqual({ k: 'false' });
  });

  it('a field keyed like an Object method reads only a value given (review, 2026-10-22)', () => {
    expect(resolveParamValues([field({ key: 'constructor', type: 'boolean', required: false })] as any, {})).toEqual({});
    expect(resolveParamValues([field({ key: 'toString', required: false })] as any, {})).toEqual({});
    expect(resolveParamValues([field({ key: 'constructor', type: 'boolean' })] as any, { constructor: 'yes' })).toEqual({ constructor: 'true' });
  });

  it('an optional choice is cleared with a blank; a required one says it is required (HB-0363)', () => {
    const p = [field({ type: 'choice', required: false, options: ['formal', 'casual'] })] as any;
    expect(resolveParamValues(p, {})).toEqual({});
    expect(resolveParamValues(p, { k: '' })).toEqual({ k: '' });
    expect(resolveParamValues(p, { k: '  ' })).toEqual({ k: '' });
    expect(resolveParamValues([{ ...p[0], default: 'formal' }], { k: '' })).toEqual({ k: '' });
    expect(() => resolveParamValues(p, { k: 'stern' })).toThrow(/must be one of: formal, casual/);
    expect(() => resolveParamValues([{ ...p[0], required: true }], { k: '' })).toThrow(/"K" is required/);
  });

  it('a repo field whose repo name is longer than a copy carries is refused (HB-0320)', async () => {
    const { store, provider } = await world();
    const data = gzipSync(Buffer.from(JSON.stringify({
      format: 'hatchabot-template', version: 1, exportedAt: 'now',
      agent: { name: 'Pantry', persona: '' }, files: {}, ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [],
      parameters: [field({ key: 'repo', label: 'Recipes repo', target: 'datasource' })],
    })));
    expect(() => importTemplate({ store, provider }, data, { ownerId: 'owner-a', values: { repo: `git@git.example.org:pantry/${'r'.repeat(129)}.git` } }))
      .toThrow(/"Recipes repo": the repo name is over 128 characters/);
    expect(importTemplate({ store, provider }, data, { ownerId: 'owner-a', values: { repo: `git@git.example.org:pantry/${'r'.repeat(128)}.git` } }).dataSourceValues).toHaveLength(1);
  });

  it('an optional repo or credential field keyed "constructor" left blank imports (HB-0298)', async () => {
    const { store, provider } = await world();
    for (const target of ['env', 'datasource']) {
      const data = gzipSync(Buffer.from(JSON.stringify({
        format: 'hatchabot-template', version: 1, exportedAt: 'now',
        agent: { name: `Blank ${target}`, persona: '' }, files: {}, ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [],
        parameters: [field({ key: 'constructor', required: false, target })],
      })));
      const r = importTemplate({ store, provider }, data, { ownerId: 'owner-a' });
      expect(r.envValues).toEqual([]);
      expect(r.dataSourceValues).toEqual([]);
    }
  });

  it('spaces alone do not answer a required field (review, 2026-10-22)', () => {
    expect(() => resolveParamValues([field({})] as any, { k: '   ' })).toThrow(/"K" is required/);
    expect(resolveParamValues([field({ required: false })] as any, { k: '   ' })).toEqual({ k: '   ' });
  });
});
