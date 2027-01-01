import { stubCapabilityProbe } from './helpers/capabilityContainer.js';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureOpsDoor } from './helpers/opsDoors.js';
import { memoryBudgetSection } from '../src/domain/memoryCap.js';
import Database from 'better-sqlite3';
import { buildRuntimeSpec, reapplyCurrentSettings } from '../src/orchestrator/provisioning/runtimeSpec.js';
import { provisionAgent, runProvisionSteps } from '../src/orchestrator/provisioning/setup.js';
import { rebuildAgent } from '../src/orchestrator/provisioning/rebuild.js';
import { checkpointMemory } from '../src/orchestrator/memory/checkpoint.js';
import { retryPendingSchedules, retryPendingSchedulesWhenUp } from '../src/orchestrator/schedules/templateTasks.js';
import { syncDataSourceDocs } from '../src/orchestrator/files/agentsMd.js';
import { SEARCH_KEY_REF } from '../src/orchestrator/settings/fleetKeys.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import { attributeBrave } from '../src/orchestrator/usage/sourceUsage.js';
import { AgentBusyError, whileBusy } from '../src/orchestrator/coordination/busy.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { dataSourcesSection, fenceScansForTests, memoryPolicySection, operatorSection, replaceSection, withInstallSection, DATA_SOURCES_HEADING, OPERATOR_HEADING } from '../src/openclaw/workspace.js';
import { Store } from '../src/store/store.js';
import { ChannelSetupRequired } from '../src/channels/channel.js';
import type { ChannelProvisioner } from '../src/channels/channel.js';
import { DISCORD_ID } from './support/fixtures.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { MemSecrets } from './helpers/memSecrets.js';
import { WHOLE_TEXT_READ } from './helpers/agentsMdReads.js';
import { answerCommand } from './helpers/answerCommand.js';

const folders: string[] = [];
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'provision-folder-')); folders.push(d); return d; };
afterAll(() => { for (const d of folders) rmSync(d, { recursive: true, force: true }); });

/** Channel stub: succeeds by default; can park once; records releases. */
function stubChannel(secrets: MemSecrets, opts: { parkFirst?: boolean } = {}) {
  let parked = opts.parkFirst ?? false;
  const released: string[] = [];
  let provisions = 0;
  const chan: ChannelProvisioner & { released: string[]; provisions: () => number } = {
    kind: 'telegram',
    released,
    provisions: () => provisions,
    async provision(req) {
      if (parked) {
        parked = false;
        throw new ChannelSetupRequired('paste a token', req.agentId);
      }
      provisions++;
      await secrets.put('chan/stub', 'bot-token');
      return { accountId: 'stubbot', secretRef: 'chan/stub', deepLink: 'https://t.me/stubbot' };
    },
    async release(accountId) { released.push(accountId); },
  };
  return chan;
}

async function world(opts: { failOn?: 'provision' | 'start'; parkFirst?: boolean; hostKind?: string; profile?: Partial<{ kind: string; secretRef?: string; vendor: string }> } = {}) {
  const store = new Store(new Database(':memory:'));
  const secrets = new MemSecrets();
  const provider = new MockProvider(opts.failOn ? { failOn: opts.failOn } : {});
  const channel = stubChannel(secrets, { parkFirst: opts.parkFirst });
  store.insertHost({
    id: 'h1', ownerId: 'o', kind: (opts.hostKind ?? 'local') as any, provider: 'mock',
    name: 'box', settings: {}, createdAt: 'now',
  });
  store.insertAIProfile({
    id: 'p1', ownerId: 'o', name: 'AI',
    vendor: (opts.profile?.vendor ?? 'anthropic') as any,
    kind: (opts.profile?.kind ?? 'api_key') as any,
    model: 'claude-opus-4-8',
    // A realistic cloud menu so per-agent pins to a listed model are honoured.
    models: ['claude-sonnet-5', 'claude-haiku-4-5'],
    secretRef: 'secretRef' in (opts.profile ?? {}) ? opts.profile!.secretRef : 'ai/p1',
    createdAt: 'now',
  });
  await secrets.put('ai/p1', 'sk-test');
  const deps = { store, operations: quietOperations(store), opsDoor: NO_OPS_DOOR, secrets, provider, channel, sleep: async () => {} };
  return { store, secrets, provider, channel, deps };
}

const INPUT = { ownerId: 'o', name: 'Kitchen', aiProfileId: 'p1', hostId: 'h1' };

it('keeps an optional setup failure in the agent event trail (HB-1603)', async () => {
  const w = await world();
  const { agent } = await provisionAgent(w.deps, INPUT);
  const log = vi.fn();
  const runtimeSpec = await buildRuntimeSpec({ ...w.deps, log }, agent.id);
  runtimeSpec.onSetupWarning?.('openclaw doctor');
  expect(log).toHaveBeenCalledWith('runtime.setup_warning', { agentId: agent.id, step: 'openclaw doctor' });
  expect(eventLabel('runtime.setup_warning', { step: 'openclaw doctor' }))
    .toBe('optional setup step failed: openclaw doctor; setup continued');
});

it('checks capabilities once after create and Rebuild even when the gateway read fails', async () => {
  const w = await world();
  const reads: string[] = [];
  stubCapabilityProbe(w.provider, async ref => {
    reads.push(ref);
    throw new Error('gateway read failed');
  });
  const first = await provisionAgent(w.deps, INPUT);
  const made = (await runProvisionSteps(w.deps, first.agent.id)).agent;
  expect(made.state).toBe('RUNNING');
  await vi.waitFor(() => expect(reads).toEqual([made.runtimeRef]));
  const rebuilt = await rebuildAgent(w.deps, made.id);
  expect(rebuilt.state).toBe('RUNNING');
  await vi.waitFor(() => expect(reads).toEqual([made.runtimeRef, rebuilt.runtimeRef]));
});

it('saves a successful post-build discrepancy on create and its repair on Rebuild', async () => {
  const w = await world();
  let available = false;
  stubCapabilityProbe(w.provider, async () => ({ code: 0, stderr: '', stdout: JSON.stringify({ 'plugin.memory-core': available }) }));
  const { agent } = await provisionAgent(w.deps, INPUT);
  const events = () => w.store.listEvents([agent.id]).filter(e => e.event.startsWith('capability.')).map(e => [e.event, e.detail?.piece]);
  await runProvisionSteps(w.deps, agent.id);
  const label = "Memory search isn't loaded";
  await vi.waitFor(() => expect(events()).toEqual([['capability.missing', label]]));
  available = true;
  await rebuildAgent(w.deps, agent.id);
  await vi.waitFor(() => expect(events()).toEqual([['capability.fixed', label], ['capability.missing', label]]));
});

describe('curated selections are applied only with the accepted runtime spec', () => {
  it('leaves the legacy default unknown and ignores library choices for the manager', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const legacy = await buildRuntimeSpec(w.deps, agent.id);
    expect(legacy.workspace.configPatch.curatedSkills).toBeUndefined();
    expect(legacy.workspace.files['skills/gog/SKILL.md']).toBeDefined();
    await reapplyCurrentSettings(w.deps, agent.id);
    expect(w.store.getAgent(agent.id)?.appliedCuratedSkills).toBeUndefined();
    w.store.setAgentOps(agent.id, true);
    w.store.setAgentCuratedSkills(agent.id, ['hatchabot-research']);
    const ops = await buildRuntimeSpec({ ...w.deps, opsDoor: fixtureOpsDoor() }, agent.id);
    expect(ops.workspace.configPatch.curatedSkills).toBeUndefined();
    expect(ops.workspace.files['skills/hatchabot-research/SKILL.md']).toBeUndefined();
    expect(ops.workspace.files['skills/gog/SKILL.md']).toBeDefined();
  });

  it('seeds the selected files and records the rendered choice, even if desired state changes during provider work', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.setAgentCuratedSkills(agent.id, ['hatchabot-writing']);
    const original = w.provider.provision.bind(w.provider);
    w.provider.provision = async (spec) => {
      expect(spec.workspace.configPatch.curatedSkills).toEqual(['hatchabot-writing']);
      expect(spec.workspace.files['skills/hatchabot-writing/SKILL.md']).toBeDefined();
      expect(spec.workspace.files['skills/gog/SKILL.md']).toBeUndefined();
      expect(w.store.getAgent(agent.id)?.appliedCuratedSkills).toBeUndefined();
      w.store.setAgentCuratedSkills(agent.id, []);
      return original(spec);
    };
    await reapplyCurrentSettings(w.deps, agent.id);
    expect(w.store.getAgent(agent.id)).toMatchObject({ curatedSkills: [], appliedCuratedSkills: ['hatchabot-writing'] });
    w.provider.provision = original;
    await reapplyCurrentSettings(w.deps, agent.id);
    expect(w.store.getAgent(agent.id)?.appliedCuratedSkills).toEqual([]);
  });

  it('retains the previous applied selection when provider configuration fails', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.setAgentCuratedSkills(agent.id, ['gog']);
    await reapplyCurrentSettings(w.deps, agent.id);
    w.store.setAgentCuratedSkills(agent.id, []);
    w.provider.provision = async () => { throw new Error('isolated provider failure'); };
    await expect(reapplyCurrentSettings(w.deps, agent.id)).rejects.toThrow('isolated provider failure');
    expect(w.store.getAgent(agent.id)).toMatchObject({ curatedSkills: [], appliedCuratedSkills: ['gog'] });
  });
});

describe("whose Brave key a container has is recorded when it is built (HB-0578 review)", () => {
  it('a key saved or removed counts only from the build that puts it in', async () => {
    const w = await world();
    await w.secrets.put(SEARCH_KEY_REF, 'fleet-search-key-example');
    const first = await provisionAgent(w.deps, INPUT);
    expect((await runProvisionSteps(w.deps, first.agent.id)).agent.state).toBe('RUNNING');
    const id = first.agent.id;
    expect(w.store.appliedSearchKey(id)).toBe('fleet');
    const count = (hour: string) => attributeBrave(w.store, id, '2026-11-01T00', { [hour]: { brave: 3 } })[hour];
    // Its own key saved: the container still has the fleet's until it is rebuilt.
    await w.secrets.put('agent-env/own-brave', 'own-search-key-example');
    w.store.insertAgentEnv({ id: 'env-brave', agentId: id, name: 'BRAVE_API_KEY', secretRef: 'agent-env/own-brave', createdAt: 'now' });
    expect(count('2026-11-02T10')).toEqual({ brave: 3 });
    expect((await rebuildAgent(w.deps, id)).state).toBe('RUNNING');
    expect(w.store.appliedSearchKey(id)).toBe('own');
    expect(count('2026-11-02T11')).toEqual({ 'brave-own': 3 });
    // Taken off again: still its own key in there until the next build.
    w.store.deleteAgentEnv(id, 'env-brave');
    expect(count('2026-11-02T12')).toEqual({ 'brave-own': 3 });
    expect((await rebuildAgent(w.deps, id)).state).toBe('RUNNING');
    expect(count('2026-11-02T13')).toEqual({ brave: 3 });
    // No key at all in it.
    await w.secrets.delete(SEARCH_KEY_REF);
    expect((await rebuildAgent(w.deps, id)).state).toBe('RUNNING');
    expect(w.store.appliedSearchKey(id)).toBe('none');
  });
});

describe("AGENTS.md sections its code fences make unsure (HB-0520 review)", () => {
  it('what was said is kept for 200 agents at most, the least lately said going first: an agent deleted with its fence unsure is not kept for ever (sixth review)', async () => {
    const w = await world();
    const first = await provisionAgent(w.deps, INPUT);
    expect((await runProvisionSteps(w.deps, first.agent.id)).agent.state).toBe('RUNNING');
    const agent = w.store.getAgent(first.agent.id)!;
    w.provider.execResponses.set('sh', { code: 0, stdout: ['# Kitchen', '```bash', 'an example never closed', '````', '## Peers', '- Garden Helper', '````', ''].join('\n'), stderr: '' });
    const said: string[] = [];
    const sync = (id: string) => syncDataSourceDocs(w.deps, id, agent.runtimeRef!, (event, detail) => { if (event === 'agentsmd.section_unsure') said.push(String(detail.agentId)); });
    await sync(agent.id);
    // 200 more agents with the same fence, each said once (and later deleted, which nothing else forgets).
    for (let i = 0; i < 200; i++) {
      w.store.insertAgent({ id: `gone-${i}`, ownerId: `o-${i}`, name: `Gone ${i}`, slug: agent.slug, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
      await sync(`gone-${i}`);
    }
    expect(said).toHaveLength(201);
    // The first was the least lately said: forgotten, so said once more.
    await sync(agent.id);
    expect(said).toHaveLength(202);
    expect(said.at(-1)).toBe(agent.id);
    // The latest are still known.
    await sync('gone-199');
    expect(said).toHaveLength(202);
  });

  it('a sync reads each text\'s fences once and passes that to every section: a file already current is read for fences once (seventh review)', async () => {
    const w = await world();
    const first = await provisionAgent(w.deps, INPUT);
    expect((await runProvisionSteps(w.deps, first.agent.id)).agent.state).toBe('RUNNING');
    const agent = w.store.getAgent(first.agent.id)!;
    const sync = () => syncDataSourceDocs(w.deps, agent.id, agent.runtimeRef!, () => {});
    // What the sync writes for a file with an example in it.
    w.provider.execResponses.set('sh', { code: 0, stdout: ['# Kitchen', '```bash', 'ls', '```', ''].join('\n'), stderr: '' });
    w.provider.execLog.length = 0;
    await sync();
    const write = w.provider.execLog.find((c) => c[0] === 'sh' && /AGENTS\.md"?\.tmp/.test(String(c[1])));
    const current = Buffer.from(/echo "([A-Za-z0-9+/=]+)" \| base64 -d/.exec(String(write?.[1]))![1]!, 'base64').toString('utf8');
    // That file, synced again: nothing to write, and its fences read once (three scans), with the install section's own (two).
    w.provider.execResponses.set('sh', { code: 0, stdout: current, stderr: '' });
    w.provider.execLog.length = 0;
    const before = fenceScansForTests();
    await sync();
    expect(fenceScansForTests() - before).toBe(5);
    expect(w.provider.execLog.some((c) => c[0] === 'sh' && /AGENTS\.md"?\.tmp/.test(String(c[1])))).toBe(false);
  });

  it('are left as they are, and the agent\'s Activity says which, and what to fix', async () => {
    const w = await world();
    const first = await provisionAgent(w.deps, INPUT);
    expect((await runProvisionSteps(w.deps, first.agent.id)).agent.state).toBe('RUNNING');
    const agent = w.store.getAgent(first.agent.id)!;
    // Its peers were taken away, but an example above the list never closes the way it opens.
    const md = ['# Kitchen', '```bash', 'an example never closed', '````', '## Peers', '- Garden Helper', '````', ''].join('\n');
    w.provider.execResponses.set('sh', { code: 0, stdout: md, stderr: '' });
    const logged: Array<{ event: string; detail: Record<string, unknown> }> = [];
    await syncDataSourceDocs(w.deps, agent.id, agent.runtimeRef!, (event, detail) => logged.push({ event, detail }));
    const unsure = logged.filter((l) => l.event === 'agentsmd.section_unsure');
    // The line the readings part on, and the fence it should close.
    expect(unsure).toEqual([{ event: 'agentsmd.section_unsure', detail: { agentId: agent.id, headings: ['## Peers'], line: 4, fence: '```', opened: 2 } }]);
    expect(eventLabel(unsure[0]!.event, unsure[0]!.detail)).toBe('AGENTS.md line 4: some Markdown readers take it to close the code fence opened on line 2 and others do not, so "Peers" was left as it was. Close that fence with ``` on a line of its own, then rebuild');
    // The next syncs, the file as it was: said once, not on every one.
    const sync = () => syncDataSourceDocs(w.deps, agent.id, agent.runtimeRef!, (event, detail) => logged.push({ event, detail }));
    await sync();
    await sync();
    expect(logged.filter((l) => l.event === 'agentsmd.section_unsure')).toHaveLength(1);
    // The file changed, the fence still not closed: said again, once.
    w.provider.execResponses.set('sh', { code: 0, stdout: md.replace('# Kitchen', '# Kitchen\n\nA note.'), stderr: '' });
    await sync();
    await sync();
    expect(logged.filter((l) => l.event === 'agentsmd.section_unsure').map((l) => l.detail.line)).toEqual([4, 6]);
    // A file whose fences close: nothing said.
    w.provider.execResponses.set('sh', { code: 0, stdout: '# Kitchen\n```bash\nls\n```\n', stderr: '' });
    logged.length = 0;
    await sync();
    expect(logged.map((l) => l.event)).not.toContain('agentsmd.section_unsure');
    // Broken the same way again later: said again.
    w.provider.execResponses.set('sh', { code: 0, stdout: md, stderr: '' });
    await sync();
    expect(logged.filter((l) => l.event === 'agentsmd.section_unsure')).toHaveLength(1);
  });
});

describe('runProvisionSteps', () => {
  it('rolls back the channel lease and runtime on start failure and lands FAILED', async () => {
    const w = await world({ failOn: 'start' });
    const { agent } = await provisionAgent(w.deps, INPUT);
    expect(agent.state).toBe('FAILED');
    expect(agent.stateReason).toBeTruthy();
    expect(w.channel.released).toEqual(['stubbot']);
    expect(w.store.getChannelForAgent(agent.id)).toBeUndefined();
  });

  it('parks on ChannelSetupRequired, then resumes and clears the pendingAction', async () => {
    const w = await world({ parkFirst: true });
    const first = await provisionAgent(w.deps, INPUT);
    expect(first.agent.state).toBe('PROVISIONING');
    expect(first.agent.pendingAction?.type).toBe('bot_token');
    expect(first.setupRequired?.instructions).toContain('token');

    const second = await runProvisionSteps(w.deps, first.agent.id);
    expect(second.agent.state).toBe('RUNNING');
    expect(second.agent.pendingAction).toBeFalsy();
  });

  it('a template\'s quiet task is made quiet; one that says nothing announces, as before (2026-10-10)', async () => {
    const w = await world({ parkFirst: true });
    const first = await provisionAgent(w.deps, INPUT);
    // The owner's chat is known, so an announcing task has somewhere to post.
    w.store.setAccountTelegram('o', '502');
    w.store.setPendingSchedules(first.agent.id, [
      { name: 'Quiet check', message: 'Check the inbox.', everyMs: 900_000, announce: false },
      { name: 'Morning brief', message: 'Post the brief.', cron: '0 8 * * *' },
    ]);
    const second = await runProvisionSteps(w.deps, first.agent.id);
    expect(second.agent.state).toBe('RUNNING');
    const added = (name: string) => w.provider.execLog.find((c) => c[0] === 'cron' && c[1] === 'add' && c.includes(name))!;
    expect(added('Quiet check')).toContain('--no-deliver');
    expect(added('Quiet check')).not.toContain('--announce');
    expect(added('Morning brief')).toContain('--announce');
    expect(w.store.getPendingSchedules(first.agent.id)).toEqual([]);
  });

  it('a template\'s announcing task with no one to post to yet is remembered for the repair pass (review A17)', async () => {
    const w = await world({ parkFirst: true });
    const first = await provisionAgent(w.deps, INPUT);
    // The owner has not messaged the new bot yet: no chat to post to.
    w.store.setPendingSchedules(first.agent.id, [{ name: 'Morning brief', message: 'Post the brief.', cron: '0 8 * * *' }]);
    w.provider.execResponses.set('cron add', { code: 0, stdout: '{"id":"brief-1"}', stderr: '' });
    await runProvisionSteps(w.deps, first.agent.id);
    expect(w.provider.execLog.find((c) => c[0] === 'cron' && c[1] === 'add' && c.includes('Morning brief'))).toContain('--no-deliver');
    expect(w.store.quietedCrons(first.agent.id)).toEqual(['brief-1']);
  });

  it("a task listing that fails keeps the template's tasks parked, not added blind (A50)", async () => {
    const w = await world({ parkFirst: true });
    const first = await provisionAgent(w.deps, INPUT);
    const parked = [{ name: 'Morning brief', message: 'Post the brief.', cron: '0 8 * * *' }];
    w.store.setPendingSchedules(first.agent.id, parked);
    w.provider.execResponses.set('cron list', { code: 1, stdout: '', stderr: 'gateway restarting' });
    await runProvisionSteps(w.deps, first.agent.id);
    expect(w.provider.execLog.some((c) => c[0] === 'cron' && c[1] === 'add')).toBe(false);
    expect(w.store.getPendingSchedules(first.agent.id)).toEqual([{ ...parked[0], why: expect.stringMatching(/could not be read/) }]);
  });

  it('a template task the gateway refused at setup is added by the next rebuild, once (audit #017)', async () => {
    const w = await world({ parkFirst: true });
    const first = await provisionAgent(w.deps, INPUT);
    const parked = [{ name: 'Morning brief', message: 'Post the brief.', everyMs: 3_600_000 }];
    w.store.setPendingSchedules(first.agent.id, parked);
    w.provider.execResponses.set('cron add', { code: 1, stdout: '', stderr: 'gateway busy' });
    expect((await runProvisionSteps(w.deps, first.agent.id)).agent.state).toBe('RUNNING');
    expect(w.store.getPendingSchedules(first.agent.id)).toEqual([{ ...parked[0], why: expect.stringMatching(/refused it: .*gateway busy/) }]);
    const adds = () => w.provider.execLog.filter((c) => c[0] === 'cron' && c[1] === 'add' && c.includes('Morning brief')).length;
    expect(adds()).toBe(1);
    w.provider.execResponses.set('cron add', { code: 0, stdout: '{"id":"brief-1"}', stderr: '' });
    expect((await rebuildAgent(w.deps, first.agent.id)).state).toBe('RUNNING');
    expect(adds()).toBe(2);
    expect(w.store.getPendingSchedules(first.agent.id)).toEqual([]);
    // Nothing parked any more: a later rebuild adds nothing.
    expect((await rebuildAgent(w.deps, first.agent.id)).state).toBe('RUNNING');
    expect(adds()).toBe(2);
  });

  it('a template task still waiting is added once a started agent answers, not only by a rebuild (HB-0231)', async () => {
    const w = await world({ parkFirst: true });
    const first = await provisionAgent(w.deps, INPUT);
    const parked = [{ name: 'Morning brief', message: 'Post the brief.', everyMs: 3_600_000 }];
    w.store.setPendingSchedules(first.agent.id, parked);
    w.provider.execResponses.set('cron add', { code: 1, stdout: '', stderr: 'gateway busy' });
    await runProvisionSteps(w.deps, first.agent.id);
    expect(w.store.getPendingSchedules(first.agent.id)).toHaveLength(1);
    const adds = () => w.provider.execLog.filter((c) => c[0] === 'cron' && c[1] === 'add' && c.includes('Morning brief')).length;
    // Started again, its gateway not healthy yet: it waits for it, then adds the task.
    w.provider.execResponses.set('cron add', { code: 0, stdout: '{"id":"brief-1"}', stderr: '' });
    const realStatus = w.provider.status.bind(w.provider);
    let asks = 0;
    w.provider.status = async (ref) => (++asks < 3 ? { phase: 'running', healthy: false } as any : realStatus(ref));
    const slept: number[] = [];
    await retryPendingSchedulesWhenUp(w.deps, first.agent.id, () => {}, async (ms) => { slept.push(ms); });
    expect(slept).toHaveLength(2);
    expect(adds()).toBe(2);
    expect(w.store.getPendingSchedules(first.agent.id)).toEqual([]);
    // Nothing waiting: nothing asked.
    await retryPendingSchedulesWhenUp(w.deps, first.agent.id, () => {}, async () => {});
    expect(adds()).toBe(2);
  });

  it('a retry while something holds the agent waits for it, then adds the task (HB-0834 review); a stopped agent is not tried (HB-0231)', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const brief = [{ name: 'Morning brief', message: 'Post the brief.', everyMs: 3_600_000 }];
    w.store.setPendingSchedules(agent.id, brief);
    const adds = () => w.provider.execLog.filter((c) => c[0] === 'cron' && c[1] === 'add').length;
    const before = adds();
    let retried: Promise<void> | undefined;
    await whileBusy(agent.id, async () => {
      await expect(retryPendingSchedules(w.deps, agent.id)).rejects.toBeInstanceOf(AgentBusyError);
      retried = retryPendingSchedulesWhenUp(w.deps, agent.id, () => {}, async () => {});
      await new Promise((r) => setTimeout(r, 20));
      expect(adds()).toBe(before); // its turn waits for whatever holds it
    });
    await retried; // tried once; the wait for its turn goes on in the background
    for (let i = 0; i < 50 && adds() === before; i++) await new Promise((r) => setTimeout(r, 5));
    // Was: quietly left, the task waiting for the next start.
    expect(adds()).toBe(before + 1);
    expect(w.store.getPendingSchedules(agent.id)).toEqual([]);
    w.store.setPendingSchedules(agent.id, brief);
    w.store.setAgentState(agent.id, 'STOPPED');
    expect(await retryPendingSchedules(w.deps, agent.id)).toHaveLength(1);
    expect(adds()).toBe(before + 1);
    w.store.setAgentState(agent.id, 'RUNNING');
    expect(await retryPendingSchedules(w.deps, agent.id)).toEqual([]);
    expect(adds()).toBe(before + 2);
  });

  it('a template task a started agent refuses is asked for once, and waits for the next start', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.setPendingSchedules(agent.id, [{ name: 'Morning brief', message: 'Post the brief.', everyMs: 3_600_000 }]);
    answerCommand(w.provider, 'cron add', 'no such model', 1);
    const adds = () => w.provider.execLog.filter((c) => c[0] === 'cron' && c[1] === 'add').length;
    const before = adds();
    const logged: string[] = [];
    await retryPendingSchedulesWhenUp(w.deps, agent.id, (event) => { logged.push(event); }, async () => {});
    // Only an agent something else holds is tried again, in the background: time for a try that should not come.
    await new Promise((r) => setTimeout(r, 20));
    expect(adds()).toBe(before + 1);
    expect(logged).toEqual(['schedule.apply_failed']);
    expect(w.store.getPendingSchedules(agent.id)).toEqual([expect.objectContaining({ name: 'Morning brief', why: expect.stringMatching(/refused it: .*no such model/) })]);
  });

  it('two template tasks of one name: the second, refused once, is added on a retry; another task by the name still keeps it waiting (HB-0962)', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    // A gateway that keeps the tasks it is given; the second add is refused once.
    const jobs: Array<Record<string, unknown>> = [];
    let refuseSecond = true;
    const realExec = w.provider.exec.bind(w.provider);
    w.provider.exec = async (ref, argv, opts) => {
      if (argv[0] === 'cron' && argv[1] === 'list') return { code: 0, stderr: '', stdout: JSON.stringify({ jobs }) };
      if (argv[0] === 'cron' && argv[1] === 'add') {
        const at = (flag: string) => argv[argv.indexOf(flag) + 1];
        if (at('--message') === 'Plan dinner.' && refuseSecond) { refuseSecond = false; return { code: 1, stdout: '', stderr: 'gateway busy' }; }
        const id = `j${jobs.length + 1}`;
        jobs.push({ id, enabled: true, name: at('--name'), schedule: { kind: 'cron', expr: at('--cron') }, payload: { kind: 'agentTurn', message: at('--message') } });
        return { code: 0, stderr: '', stdout: JSON.stringify({ id }) };
      }
      return realExec(ref, argv, opts);
    };
    const first = { name: 'Morning', message: 'Post the brief.', cron: '0 8 * * *' };
    const second = { name: 'Morning', message: 'Plan dinner.', cron: '0 9 * * *' };
    w.store.setPendingSchedules(agent.id, [first, second]);
    const waiting = await retryPendingSchedules(w.deps, agent.id);
    expect(waiting).toMatchObject([{ ...second, why: expect.stringMatching(/refused it: gateway busy/) }]);
    expect(waiting[0]?.beside).toEqual([{ message: first.message, cron: first.cron }]);
    // The gateway is well again: the second is added, not parked as a clash with the first.
    expect(await retryPendingSchedules(w.deps, agent.id)).toEqual([]);
    expect(jobs.map((j) => (j.payload as { message: string }).message)).toEqual(['Post the brief.', 'Plan dinner.']);
    // The owner's own "Morning" is still another task: a third of the name waits for them.
    jobs.push({ id: 'own', enabled: true, name: 'Morning', schedule: { kind: 'cron', expr: '0 7 * * *' }, payload: { kind: 'agentTurn', message: 'Something else' } });
    const third = { name: 'Morning', message: 'Water the plants.', cron: '0 10 * * *' };
    w.store.setPendingSchedules(agent.id, [{ ...third, beside: [{ message: first.message, cron: first.cron }, { message: second.message, cron: second.cron }] }]);
    expect(await retryPendingSchedules(w.deps, agent.id)).toMatchObject([{ ...third, why: expect.stringMatching(/another task already has this name/) }]);
    expect(jobs).toHaveLength(3);
  });

  it('a waiting task is dropped as added only when the task of its name is it; another task by that name keeps it waiting (HB-0290)', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const parked = { name: 'Morning brief', message: 'Post the brief.', everyMs: 7_200_000 };
    const listing = (job: object) => w.provider.execResponses.set('cron list', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [{ id: 'j1', enabled: true, ...job }] }) });
    const adds = () => w.provider.execLog.filter((c) => c[0] === 'cron' && c[1] === 'add').length;
    const before = adds();
    // The owner's own hourly "Morning brief" with another prompt: not this task.
    listing({ name: 'Morning brief', schedule: { kind: 'every', everyMs: 3_600_000 }, payload: { kind: 'agentTurn', message: 'Something else' } });
    w.store.setPendingSchedules(agent.id, [parked]);
    expect(await retryPendingSchedules(w.deps, agent.id)).toEqual([{ ...parked, why: expect.stringMatching(/another task already has this name/) }]);
    expect(adds()).toBe(before);
    // The same task, landed by an earlier try whose answer was lost: done, and not added twice.
    listing({ name: 'Morning brief', schedule: { kind: 'every', everyMs: 7_200_000 }, payload: { kind: 'agentTurn', message: 'Post the brief.' } });
    expect(await retryPendingSchedules(w.deps, agent.id)).toEqual([]);
    expect(adds()).toBe(before);
    // A cron-expression one: its expression and zone are compared too.
    const daily = { name: 'Daily menu', message: 'Plan dinner.', cron: '0 9 * * *', tz: 'UTC' };
    listing({ name: 'Daily menu', schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'Pacific/Chatham' }, payload: { kind: 'agentTurn', message: 'Plan dinner.' } });
    w.store.setPendingSchedules(agent.id, [daily]);
    expect(await retryPendingSchedules(w.deps, agent.id)).toHaveLength(1);
  });

  it('retries from FAILED reusing the already-created channel row', async () => {
    const w = await world({ failOn: 'start' });
    const { agent } = await provisionAgent(w.deps, INPUT);
    expect(agent.state).toBe('FAILED');

    // "fix" the provider, retry: channel must be re-provisioned (it was rolled
    // back) but the flow completes to RUNNING.
    const healthy = new MockProvider();
    const again = await runProvisionSteps({ ...w.deps, provider: healthy }, agent.id);
    expect(again.agent.state).toBe('RUNNING');
    expect(w.store.getChannelForAgent(agent.id)?.accountId).toBe('stubbot');
  });
});

describe('one bot token, one runtime', () => {
  it('refuses to wire an agent to an identity another agent already holds', async () => {
    const w = await world();
    const first = await provisionAgent(w.deps, INPUT);
    expect(first.agent.state).toBe('RUNNING');
    expect(w.store.getChannelForAgent(first.agent.id)?.accountId).toBe('stubbot');

    // The stub hands out @stubbot again — which is what a rejected-but-still-
    // pending token does on a Retry. Two containers polling one token flip-flop
    // every message, so this has to fail rather than "work".
    const second = await provisionAgent(w.deps, { ...INPUT, name: 'Second' });
    expect(second.agent.state).toBe('FAILED');
    expect(second.agent.stateReason).toContain('Kitchen');
    expect(w.store.getChannelForAgent(second.agent.id)).toBeUndefined();

    // And the first agent is untouched: releasing @stubbot here would delete
    // the token that IS the first agent's identity.
    expect(w.channel.released).toEqual([]);
    expect(w.store.getAgent(first.agent.id)?.state).toBe('RUNNING');
    expect(w.store.getChannelForAgent(first.agent.id)?.accountId).toBe('stubbot');
  });
});

describe('rollback must not destroy existing memory', () => {
  it('does NOT purge the volume when a retry fails on an existing runtime', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const ref = w.store.getAgent(agent.id)!.runtimeRef!;

    // Retry against a provider that fails to start: the volume predates this
    // run, so rollback must leave it alone. Purging here destroyed months of
    // memory in the field.
    const broken = new MockProvider({ failOn: 'start' });
    broken.runtimes.set(ref, (w.provider as any).runtimes.get(ref));
    broken.stateStore.set(ref, Buffer.from('the-agents-memory'));
    // The real path: a live agent goes FAILED (e.g. reconcile after a reboot),
    // the owner taps Retry, and the retry's health check times out.
    w.store.setAgentState(agent.id, 'FAILED', 'runtime missing');
    await runProvisionSteps({ ...w.deps, provider: broken }, agent.id);

    expect(w.store.getAgent(agent.id)!.state).toBe('FAILED');
    expect(broken.runtimes.get(ref)!.purged).toBe(false);
    expect(broken.stateStore.get(ref)!.toString()).toBe('the-agents-memory');
  });

  it('DOES purge storage it created itself', async () => {
    const w = await world({ failOn: 'start' });
    const { agent } = await provisionAgent(w.deps, INPUT);
    expect(agent.state).toBe('FAILED');
    const rt = [...(w.provider as any).runtimes.values()][0] as any;
    expect(rt?.purged).toBe(true);
  });
});

describe('rebuildAgent', () => {
  it('walks RUNNING → REBUILDING → RUNNING reusing the same runtime ref', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const refBefore = w.store.getAgent(agent.id)!.runtimeRef;
    const rebuilt = await rebuildAgent(w.deps, agent.id);
    expect(rebuilt.state).toBe('RUNNING');
    expect(w.store.getAgent(agent.id)!.runtimeRef).toBe(refBefore);
  });

  it('a new container ends what its Clear from Alerts covered, so the next one shows again (HB-0409)', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    // Restart and memory counts start again with the container, a rebuild puts the lockdown back, and it is the one that was needed (HB-0473). Disk use carries on.
    w.store.setAgentAttentionAck(agent.id, 'disk:12\nmemory\nopsDrift\nrebuild:a newer runtime image is available\nrestart:1');
    await rebuildAgent(w.deps, agent.id);
    expect(w.store.getAgent(agent.id)!.attentionAck).toBe('disk:12');
    w.store.setAgentAttentionAck(agent.id, 'opsDrift');
    await rebuildAgent(w.deps, agent.id);
    expect(w.store.getAgent(agent.id)!.attentionAck).toBeUndefined();
  });

  it('takes the pre-rebuild snapshot BEFORE stopping/replacing the container', async () => {
    // The snapshot moved out of the route into the task; it must still run
    // while the agent is RUNNING and before the old container is torn down —
    // otherwise the "insurance" copy captures nothing.
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    // Make the container's core files readable so the capture actually stores.
    (w.provider as any).execResponses.set('sh', { code: 0, stdout: '# Memory\n- soup\n', stderr: '' });
    // Snapshot count observed at the instant the old container is stopped.
    let snapsAtStop = -1;
    const origStop = w.provider.stop.bind(w.provider);
    (w.provider as any).stop = async (ref: string) => {
      snapsAtStop = w.store.listSnapshots(agent.id).length;
      return origStop(ref);
    };

    await rebuildAgent(w.deps, agent.id);

    const snaps = w.store.listSnapshots(agent.id);
    expect(snaps.some((s) => s.reason === 'pre-rebuild')).toBe(true);
    expect(snapsAtStop).toBe(1); // captured before the stop, not after
  });

  it('rebuilds a STOPPED agent without trying to snapshot it', async () => {
    // A STOPPED agent can't be read, so no snapshot is attempted — and the
    // rebuild must still succeed rather than choke on a failed capture.
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    await w.provider.stop(w.store.getAgent(agent.id)!.runtimeRef!);
    w.store.setAgentState(agent.id, 'STOPPED');
    const rebuilt = await rebuildAgent(w.deps, agent.id);
    expect(rebuilt.state).toBe('RUNNING');
    expect(w.store.listSnapshots(agent.id)).toHaveLength(0);
  });

  it('lands FAILED (not stuck REBUILDING) when the container will not start', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const broken = new MockProvider({ failOn: 'start' });
    // carry over the runtime so previousRef resolves
    broken.runtimes.set(
      w.store.getAgent(agent.id)!.runtimeRef!,
      (w.provider as any).runtimes.get(w.store.getAgent(agent.id)!.runtimeRef!),
    );
    const rebuilt = await rebuildAgent({ ...w.deps, provider: broken }, agent.id);
    expect(rebuilt.state).toBe('FAILED');
    expect(rebuilt.stateReason).toBeTruthy();
  });

  it('rejects rebuild from non-rebuildable states', async () => {
    const w = await world({ parkFirst: true });
    const { agent } = await provisionAgent(w.deps, INPUT); // parked PROVISIONING
    w.store.setAgentRuntimeRef(agent.id, 'mock://x');
    await expect(rebuildAgent(w.deps, agent.id)).rejects.toThrow(/Cannot rebuild/);
  });

  it('stops the replacement container when the health check gives up', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const ref = w.store.getAgent(agent.id)!.runtimeRef!;
    // A container that starts but never comes healthy — the way a slow or
    // wedged gateway actually fails. Without an explicit stop it would sit
    // there POLLING THE BOT while the card says FAILED, and reconcile has no
    // running+FAILED rule to ever mend that.
    const slow = new MockProvider({ healthyAfter: 100_000 });
    slow.runtimes.set(ref, (w.provider as any).runtimes.get(ref));
    const rebuilt = await rebuildAgent({ ...w.deps, provider: slow }, agent.id);
    expect(rebuilt.state).toBe('FAILED');
    expect(slow.runtimes.get(ref)!.phase).toBe('stopped');
  });

  it('keeps reporting the OLD model when a rebuild onto a new profile fails', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    expect(w.store.getAgent(agent.id)!.appliedModel).toBe('claude-opus-4-8');

    // Owner switches the profile, then the rebuild dies before the provider
    // accepts the new spec. Recording "applied" at spec-render time made the
    // card claim the new model while the old container kept running.
    w.store.insertAIProfile({
      id: 'p2', ownerId: 'o', name: 'AI2', vendor: 'anthropic', kind: 'api_key',
      model: 'claude-fable-5', secretRef: 'ai/p1', createdAt: 'now',
    });
    w.store.setAgentAIProfile(agent.id, 'p2');
    const broken = new MockProvider({ failOn: 'provision' });
    // The same Docker as before, with the agent's volume on it: the rebuild's first look finds it (HB-1739).
    broken.volumesThere = (refs) => w.provider.volumesThere(refs);
    const rebuilt = await rebuildAgent({ ...w.deps, provider: broken }, agent.id);
    expect(rebuilt.state).toBe('FAILED');
    expect(w.store.getAgent(agent.id)!.appliedProfileId).toBe('p1');
    expect(w.store.getAgent(agent.id)!.appliedModel).toBe('claude-opus-4-8');
  });
});

describe('pairing happens once per person, not once per agent', () => {
  it("seeds a later agent's allowlist with the owner's already-bound Telegram id", async () => {
    const w = await world();
    // Agent #1: the first-contact claim bound the owner's Telegram identity.
    const first = await provisionAgent(w.deps, INPUT);
    w.store.bindMembershipChannelUser(first.agent.id, 'o', '10001');

    // Agent #2 must trust the same person from birth: id carried onto the
    // owner membership and into allowFrom — no "access not configured", no
    // pairing code, no second message.
    const second = await provisionAgent(w.deps, { ...INPUT, name: 'Second' });
    // (channel stub reuses @stubbot, so the clash guard fails this one — the
    // membership row is what we're testing, and it's created up front.)
    const owner = w.store.listMemberships(second.agent.id).find((m) => m.userId === 'o');
    expect(owner?.channelUserId).toBe('10001');
  });

  it('leaves the very first agent to the pairing claim (nothing known yet)', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const owner = w.store.listMemberships(agent.id).find((m) => m.userId === 'o');
    expect(owner?.channelUserId).toBeUndefined();
  });
});

describe('buildRuntimeSpec', () => {
  it('api-key profile: key in env, no mounts, members seeded into allowFrom', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.insertMembership({
      id: 'm2', agentId: agent.id, userId: 'u2', role: 'user',
      channelUserId: '555', status: 'active',
    });
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.env.ANTHROPIC_API_KEY).toBe('sk-test');
    expect(spec.hostMounts).toEqual([]);
    // With somebody on the list the door rests SHUT: a DM from anyone else is
    // dropped in silence rather than answered with a pairing code (v2.15.0).
    expect(spec.workspace.configPatch.telegram?.dmPolicy).toBe('allowlist');
    expect(spec.workspace.configPatch.telegram?.allowFrom).toEqual(['555']);
  });

  it('an agent nobody can reach yet stays in pairing, or it would be unreachable', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    // No member carries a telegram id, so allowFrom is empty: allowlist mode
    // would lock out the owner themself.
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.workspace.configPatch.telegram?.allowFrom).toEqual([]);
    expect(spec.workspace.configPatch.telegram?.dmPolicy).toBe('pairing');
  });

  it('"anyone can knock" keeps the pairing door open by choice', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.insertMembership({
      id: 'm3', agentId: agent.id, userId: 'u3', role: 'user',
      channelUserId: '777', status: 'active',
    });
    w.store.setAllowKnocks(agent.id, true);
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.workspace.configPatch.telegram?.dmPolicy).toBe('pairing');
  });

  it('subscription + stored token: CLAUDE_CODE_OAUTH_TOKEN env, no ~/.claude mount', async () => {
    const w = await world({ profile: { kind: 'subscription', secretRef: 'ai/p1' } });
    const { agent } = await provisionAgent(w.deps, INPUT);
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-test');
    expect(spec.hostMounts).toEqual([]);
    expect(spec.workspace.configPatch.setupToken).toBe('sk-test');
  });

  it('local vendor: no credential injected, no mount, ollama provider in the patch', async () => {
    const w = await world({ profile: { kind: 'api_key', vendor: 'local', secretRef: undefined } });
    (w.store as any).db
      .prepare('UPDATE ai_profiles SET base_url = ?, model = ? WHERE id = ?')
      .run('http://172.17.0.1:11434/v1', 'qwen3.6:27b-q8_0', 'p1');
    const { agent } = await provisionAgent(w.deps, INPUT);
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    // Nothing credential-like to inject — only orientation (host name) and
    // the volume-resident gog home (a PATH, not a credential).
    expect(spec.env).toEqual({
      TZ: expect.any(String),
      HATCHABOT_HOST_NAME: expect.any(String),
      HATCHABOT_MEMORY_CAP: '3g',
      GOG_HOME: '/home/node/.openclaw/connections/gog',
      // $HOME is the persistent volume, so the user-install locations are on
      // PATH for every process — that's what makes a tool the agent installs
      // for itself survive a rebuild AND stay runnable by name.
      PATH: expect.stringContaining('/home/node/.local/bin'),
      NPM_CONFIG_PREFIX: '/home/node/.npm-global',
      // How long a chat-app message may take to get going (channelTimeout.ts): not a credential.
      OPENCLAW_TELEGRAM_SPOOLED_HANDLER_TIMEOUT_MS: '1800000',
    });
    expect(spec.hostMounts).toEqual([]); // no ~/.claude
    expect(spec.workspace.configPatch.provider).toBe('ollama');
    expect(spec.workspace.configPatch.baseUrl).toBe('http://172.17.0.1:11434/v1');
  });

  it('refuses a machine-login subscription profile on a non-local host (provision fails + rolls back)', async () => {
    const w = await world({ hostKind: 'gce', profile: { kind: 'subscription', secretRef: undefined } });
    const { agent } = await provisionAgent(w.deps, INPUT);
    expect(agent.state).toBe('FAILED');
    expect(w.channel.released).toEqual(['stubbot']); // lease not kept
  });

  it('tells the agent where it runs: container hostname + HATCHABOT_HOST_NAME', async () => {
    // On a non-local host the label is the host row's name; a Move re-renders
    // the spec, so the answer stays true as the agent hops machines.
    const w = await world({ hostKind: 'cloud' });
    const { agent } = await provisionAgent(w.deps, INPUT);
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.env.HATCHABOT_HOST_NAME).toBe('box');
    expect(spec.hostname).toBe(`${agent.slug}.box`);
  });

  it('injects the fleet media key (voice transcription) unless the profile supplies its own', async () => {
    const w = await world();
    await w.secrets.put('media/gemini-api-key', 'gm-fleet');
    const { agent } = await provisionAgent(w.deps, INPUT);
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.env.GEMINI_API_KEY).toBe('gm-fleet');

    // A google-vendor profile's own key must win over the fleet media key.
    const w2 = await world({ profile: { vendor: 'google' } });
    await w2.secrets.put('media/gemini-api-key', 'gm-fleet');
    const r2 = await provisionAgent(w2.deps, INPUT);
    const spec2 = await buildRuntimeSpec(w2.deps, r2.agent.id);
    expect(spec2.env.GEMINI_API_KEY).toBe('sk-test'); // the profile's key
  });

  it('an OpenAI source provisions as the openai provider with OPENAI_API_KEY', async () => {
    // OpenClaw's model refs are `<provider>/<model>`; a profile configured
    // under the wrong prefix provisions healthy and fails on first use.
    const w = await world({ profile: { vendor: 'openai' } });
    const { agent } = await provisionAgent(w.deps, INPUT);
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.workspace.configPatch?.provider).toBe('openai');
    expect(spec.env.OPENAI_API_KEY).toBe('sk-test');
    expect(spec.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('seeds the gog skill so every agent can teach its owner the connect flow', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.workspace.files['skills/gog/SKILL.md']).toContain('--remote --step 1');
    expect(spec.env.GOG_HOME).toBe('/home/node/.openclaw/connections/gog');
  });

  it('allows a setup-token subscription on a runner: token injected, no mount', async () => {
    // A `claude setup-token` (secretRef present) is pure data — it rides to any
    // host, so Claude Max works on a runner where the machine login can't reach.
    const w = await world({ hostKind: 'cloud', profile: { kind: 'subscription', secretRef: 'ai/p1' } });
    const { agent } = await provisionAgent(w.deps, INPUT);
    expect(agent.state).not.toBe('FAILED');
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-test');
    expect(spec.hostMounts).toEqual([]); // no ~/.claude mount to leave behind
    expect(spec.workspace.configPatch.setupToken).toBe('sk-test');
  });

  it('data-source folders mount with per-source ro/rw access', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const notes = tempDir(), work = tempDir(); // one that is not there is left out (HB-2118)
    w.store.insertDataSource({ id: 'd1', agentId: agent.id, kind: 'folder', access: 'ro', mountName: 'notes', hostPath: notes, createdAt: 'now' });
    w.store.insertDataSource({ id: 'd2', agentId: agent.id, kind: 'folder', access: 'rw', mountName: 'work', hostPath: work, createdAt: 'now' });
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    const mounts = (spec.hostMounts ?? []).filter((m) => m.target.startsWith('/data/'));
    expect(mounts).toContainEqual({ source: notes, target: '/data/notes', readonly: true });
    expect(mounts).toContainEqual({ source: work, target: '/data/work', readonly: false });
  });

  it('a mount-at-host-path folder binds at its ORIGINAL path (adopted agents)', async () => {
    const w = await world();
    const data = tempDir();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.insertDataSource({ id: 'd1', agentId: agent.id, kind: 'folder', access: 'ro', mountName: 'srv-data', hostPath: data, mountAtHostPath: true, createdAt: 'now' });
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    // bound at the source path so the agent's existing references resolve…
    expect(spec.hostMounts).toContainEqual({ source: data, target: data, readonly: true });
    // …and NOT remapped under /data/<name>
    expect((spec.hostMounts ?? []).some((m) => m.target === '/data/srv-data')).toBe(false);
  });

  it('allocates a stable gateway port/token across calls', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const s1 = await buildRuntimeSpec(w.deps, agent.id);
    const s2 = await buildRuntimeSpec(w.deps, agent.id);
    expect(s1.ports).toEqual([{ host: 19100, container: 18789 }]);
    expect(s2.ports).toEqual(s1.ports);
    expect(s1.workspace.configPatch.gatewayToken).toBe(s2.workspace.configPatch.gatewayToken);
  });
});

describe('per-agent model override', () => {
  it('cloud: buildRuntimeSpec runs the override, applied model records it', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, { ...INPUT, model: 'claude-sonnet-5' });
    expect(agent.model).toBe('claude-sonnet-5');
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.workspace.configPatch.model).toBe('claude-sonnet-5');
    // recordApplied stamps the model the runtime actually used.
    await runProvisionSteps(w.deps, agent.id);
    expect(w.store.getAgent(agent.id)!.appliedModel).toBe('claude-sonnet-5');
  });

  it('cloud: no override follows the profile default', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    expect(agent.model).toBeUndefined();
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.workspace.configPatch.model).toBe('claude-opus-4-8');
  });

  it('local: the override is dropped — local agents follow the source’s one model', async () => {
    const w = await world({ profile: { kind: 'api_key', vendor: 'local', secretRef: undefined } });
    (w.store as any).db
      .prepare('UPDATE ai_profiles SET base_url = ?, model = ? WHERE id = ?')
      .run('http://172.17.0.1:11434/v1', 'qwen3.6:27b-q8_0', 'p1');
    // Ask for an override anyway: createAgentRecord must refuse to store it.
    const { agent } = await provisionAgent(w.deps, { ...INPUT, model: 'claude-sonnet-5' });
    expect(agent.model).toBeUndefined();
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.workspace.configPatch.model).toBe('qwen3.6:27b-q8_0');
  });

  it('setAgentModel round-trips and clears back to null', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.setAgentModel(agent.id, 'claude-sonnet-5');
    expect(w.store.getAgent(agent.id)!.model).toBe('claude-sonnet-5');
    w.store.setAgentModel(agent.id, null);
    expect(w.store.getAgent(agent.id)!.model).toBeUndefined();
  });

  it('a pin dropped from the source menu later never reaches the runtime', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, { ...INPUT, model: 'claude-sonnet-5' });
    expect((await buildRuntimeSpec(w.deps, agent.id)).workspace.configPatch.model)
      .toBe('claude-sonnet-5');
    // Owner edits the source and drops claude-sonnet-5 from the menu. The pin
    // is now stale — effectiveModel must fall back to the default rather than
    // write a model the source can no longer serve.
    w.store.setAIProfileModels('p1', ['claude-haiku-4-5']);
    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.workspace.configPatch.model).toBe('claude-opus-4-8');
  });
});

describe('store gateway/slug helpers', () => {
  it('ensureGatewayAccess increments ports and never reuses a deleted agent’s', async () => {
    const w = await world();
    const a = await provisionAgent(w.deps, INPUT);
    const b = await provisionAgent(w.deps, { ...INPUT, name: 'Second' });
    expect(w.store.ensureGatewayAccess(a.agent.id).port).toBe(19100);
    expect(w.store.ensureGatewayAccess(b.agent.id).port).toBe(19101);
    w.store.setAgentState(b.agent.id, 'DELETING');
    w.store.setAgentState(b.agent.id, 'DELETED');
    const c = await provisionAgent(w.deps, { ...INPUT, name: 'Third' });
    expect(w.store.ensureGatewayAccess(c.agent.id).port).toBe(19102);
  });

  it('releaseDeletedSlug renames only tombstones, never the live holder', async () => {
    const w = await world();
    const a = await provisionAgent(w.deps, INPUT);
    w.store.releaseDeletedSlug('o', 'kitchen');
    expect(w.store.getAgent(a.agent.id)!.slug).toBe('kitchen'); // live: untouched
    w.store.setAgentState(a.agent.id, 'DELETING');
    w.store.setAgentState(a.agent.id, 'DELETED');
    w.store.releaseDeletedSlug('o', 'kitchen');
    expect(w.store.getAgent(a.agent.id)!.slug).not.toBe('kitchen');
  });
});

describe('per-agent env injection', () => {
  it('injects env vars, and managed AI creds always win over a same-named var', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.insertAgentEnv({ id: 'e1', agentId: agent.id, name: 'MARKETDATA_API_KEY', secretRef: 'agent-env/e1', createdAt: 'now' });
    await w.secrets.put('agent-env/e1', 'mk-123');
    // Directly insert a var that shadows the AI key (the API refuses this name,
    // but the merge order must protect the agent even if one slips in).
    w.store.insertAgentEnv({ id: 'e2', agentId: agent.id, name: 'ANTHROPIC_API_KEY', secretRef: 'agent-env/e2', createdAt: 'now' });
    await w.secrets.put('agent-env/e2', 'HIJACK');

    const spec = await buildRuntimeSpec(w.deps, agent.id);
    expect(spec.env.MARKETDATA_API_KEY).toBe('mk-123');
    expect(spec.env.ANTHROPIC_API_KEY).toBe('sk-test'); // profile creds, not HIJACK
  });
});

describe('a rebuild whose checkpoint failed explains the "interrupted" notice', () => {
  it('posts one explanatory line to the chat after the agent is back (and nothing when the checkpoint succeeded)', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const sent: string[] = [];
    const deps = { ...w.deps, checkpointMemory: true, notify: async (_id: string, text: string) => { sent.push(text); } };
    (w.provider as MockProvider).execResponses.set('agent --agent', { code: 1, stdout: '', stderr: 'FailoverError: API rate limit reached' });
    await rebuildAgent(deps, agent.id);
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/interrupted by a gateway restart/);
    // Success path: silent.
    (w.provider as MockProvider).execResponses.set('agent --agent', { code: 0, stdout: 'DONE', stderr: '' });
    await rebuildAgent(deps, agent.id);
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toHaveLength(1);
  });
});

describe('AGENTS.md "## Data sources" stays in step with reality', () => {
  /** The base64 payload written to ONE file, decoded. The install-conventions
   *  sync writes TOOLS.md on the same path, so "the last write" is ambiguous —
   *  select by filename. */
  const written = (p: MockProvider, file = 'AGENTS.md') => {
    const w = p.execLog
      .filter((a) => a[0] === 'sh')
      .map((a) => a[1]!)
      .filter((x) => x.includes('base64 -d') && x.includes(file))
      .at(-1);
    const m = w && /echo "([A-Za-z0-9+/=]+)"/.exec(w);
    return m ? Buffer.from(m[1]!, 'base64').toString('utf8') : undefined;
  };

  async function withRepo(doc: string) {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.insertDataSource({
      id: 'ds1', agentId: agent.id, kind: 'git', access: 'rw', mountName: 'notes',
      repoUrl: 'git@github.com:me/notes.git', createdAt: 'now',
    });
    // Every execShell (the read AND the write) returns this doc; the read is
    // what matters, and a code-0 write is what the sync expects.
    (w.provider as MockProvider).execResponses.set('sh', { code: 0, stdout: doc, stderr: '' });
    await rebuildAgent(w.deps, agent.id);
    return w;
  }

  it('a PUBLIC source clones over https at rebuild — no key read, no ssh — and is described as read-only', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.insertDataSource({ id: 'dsp', agentId: agent.id, kind: 'git', access: 'ro', mountName: 'hatchabot', repoUrl: 'https://github.com/hatchabot/hatchabot.git', createdAt: 'now' });
    const p = w.provider as MockProvider;
    p.execResponses.set('sh', { code: 0, stdout: '# K\n', stderr: '' });
    p.execLog.length = 0;
    await rebuildAgent(w.deps, agent.id);
    const clone = p.execLog.map((a) => a[1]!).find((x) => x.includes('git -c credential.helper= ') && x.includes(' clone --quiet '));
    expect(clone).toContain("'https://github.com/hatchabot/hatchabot.git'");
    expect(clone).not.toMatch(/ssh-keyscan|_deploy/);
    expect(written(p)).toContain('public, read-only');
    expect(w.store.listDataSources(agent.id)[0]!.syncError ?? null).toBeNull();
  });

  it('writes the section back with each source at its real in-container path', async () => {
    const w = await withRepo('# Kitchen\n\n## Memory policy\n- shared\n');
    const out = written(w.provider as MockProvider)!;
    expect(out).toBeDefined();
    expect(out).toContain('/home/node/.openclaw/notes');   // the real path
    expect(out).toContain('you may read and write');        // its access
    expect(out).toContain('## Memory policy');              // user's file preserved
  });

  it("does not truncate content the user added below the section", async () => {
    // The bug this guards: the tail was dropped whenever no `## ` followed.
    const doc = '# K\n\n## Data sources\n- stale\n\nMy rules:\n- always CC me\n\n### Escalation\nCall me.\n';
    const w = await withRepo(doc);
    const out = written(w.provider as MockProvider)!;
    expect(out).toContain('### Escalation');
    expect(out).toContain('Call me.');
    expect(out).toContain('/home/node/.openclaw/notes');
    expect(out).not.toContain('- stale');
  });

  it('installs the consult tool + "## Peers" for a grant, and REMOVES them when the grant is revoked (audit 2026-09-11)', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.insertAgent({ id: 'peer1', ownerId: 'o', name: 'Peer', slug: 'peer', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: 'docker://peer', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    const p = w.provider as MockProvider;
    // Grant → rebuild: section written, tool installed, applied snapshot taken.
    await w.secrets.put(`agent-call-token/${agent.id}`, 'fixture-call-credential');
    w.store.setAgentPeers(agent.id, ['peer1']);
    p.execResponses.set('sh', { code: 0, stdout: '# K\n', stderr: '' });
    p.execLog.length = 0;
    await rebuildAgent(w.deps, agent.id);
    expect(written(p)).toContain('## Peers');
    expect(written(p)).toContain('- `Peer`');
    expect(p.execLog.some((c) => c[0] === 'sh' && String(c[1]).includes('call-agent'))).toBe(true);
    expect(w.store.agentsWithPeersPending('o').has(agent.id)).toBe(false);
    // Revoke → rebuild: section gone, tool + manifest removed.
    w.store.setAgentPeers(agent.id, []);
    expect(w.store.agentsWithPeersPending('o').has(agent.id)).toBe(true); // flagged until the rebuild
    p.execResponses.set('sh', { code: 0, stdout: '# K\n\n## Peers\n\n- **Peer**\n', stderr: '' });
    p.execLog.length = 0;
    await rebuildAgent(w.deps, agent.id);
    expect(written(p)).not.toContain('## Peers');
    expect(p.execLog.some((c) => c[0] === 'sh' && String(c[1]).includes('rm -f ~/.local/bin/call-agent'))).toBe(true);
    expect(w.store.agentsWithPeersPending('o').has(agent.id)).toBe(false);
  });

  it('writes nothing when the section is already current (no churn on rebuild)', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    // Both managed sections already current → the single AGENTS.md sync writes
    // nothing. Build the doc as the sync's FIXED POINT: applying both section
    // replacements twice (the second pass settles the blank-line the first
    // append leaves before the following heading), so the sync then no-ops.
    const shared = w.store.getAgent(agent.id)!.sharedMemory;
    const applyBoth = (doc: string) => {
      let n = replaceSection(doc, DATA_SOURCES_HEADING, dataSourcesSection([]));
      n = replaceSection(n, '## Memory policy', memoryPolicySection(shared));
      n = replaceSection(n, '## Memory budget', memoryBudgetSection('3g'));
      n = replaceSection(n, OPERATOR_HEADING, operatorSection(w.store.getOperatorProfile(agent.ownerId)));
      return withInstallSection(n);
    };
    const current = applyBoth(applyBoth('# K\n'));
    (w.provider as MockProvider).execResponses.set('sh', { code: 0, stdout: current, stderr: '' });
    (w.provider as MockProvider).execLog.length = 0;
    await rebuildAgent(w.deps, agent.id);
    expect(written(w.provider as MockProvider)).toBeUndefined(); // read, then stop
  });

  // 2026-10-12: a web-chat-only agent made a morning task isolated, then told
  // its owner it needed Telegram; nothing in its notes said otherwise.
  it('"## Scheduled results" tells an agent in no chat app its results go to its web chat, and follows its chat apps', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const p = w.provider as MockProvider;
    const ref = w.store.getAgent(agent.id)!.runtimeRef!;
    // In a chat app: no such section, and one left from before comes off.
    p.execResponses.set('sh', { code: 0, stdout: '# K\n\n## Scheduled results\n- old\n\n## Mine\nKeep me.\n', stderr: '' });
    p.execLog.length = 0;
    await rebuildAgent(w.deps, agent.id);
    expect(written(p)).not.toContain('## Scheduled results');
    expect(written(p)).toContain('Keep me.');
    // Its last chat app gone: the rebuild writes where its results go.
    w.store.deleteChannelForAgent(agent.id, 'all');
    w.store.setAgentWebOnly(agent.id, true);
    p.infoOverride.set(ref, { openclawVersion: '2026.9.8' });
    p.execResponses.set('sh', { code: 0, stdout: '# K\n', stderr: '' });
    p.execLog.length = 0;
    await rebuildAgent(w.deps, agent.id);
    const doc = written(p)!;
    expect(doc).toContain('## Scheduled results');
    expect(doc).toContain(`agent:${agent.slug}:main`);
    expect(doc).toContain('sessionTarget "current"');
    expect(doc).toContain('Never tell the person they need Telegram');
    // An OpenClaw too old to post into a conversation: quiet tasks, read in Hatchabot.
    p.infoOverride.set(ref, { openclawVersion: '2026.7.1' });
    p.execLog.length = 0;
    await rebuildAgent(w.deps, agent.id);
    expect(written(p)).toContain('delivery mode "none"');
    expect(written(p)).not.toContain('sessionTarget "current"');
  });
});

describe('a git source that will not clone is visible, not just logged', () => {
  const addRepo = (w: any, agentId: string) => w.store.insertDataSource({
    id: 'ds1', agentId, kind: 'git', access: 'ro', mountName: 'hatchabot-ai',
    repoUrl: 'git@github.com:me/hatchabot-ai.git', secretRef: 'ds/ds1', createdAt: 'now',
  });

  it('records WHY on the source, in the owner\'s terms — and clears it on success', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    await w.secrets.put('ds/ds1', 'PRIVATE-KEY');
    addRepo(w, agent.id);

    // The real-world failure: the deploy key isn't on the repo yet.
    (w.provider as MockProvider).execResponses.set('sh', {
      code: 128, stdout: '',
      stderr: "Cloning into '/home/node/.openclaw/hatchabot-ai'...\ngit@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n",
    });
    await rebuildAgent(w.deps, agent.id);
    const failed = w.store.getDataSource(agent.id, 'ds1')!;
    expect(failed.syncError).toMatch(/deploy key/i);
    expect(failed.syncedAt).toBeTruthy();

    // Once the key is added, the next rebuild clears the warning.
    (w.provider as MockProvider).execResponses.delete('sh');
    await rebuildAgent(w.deps, agent.id);
    expect(w.store.getDataSource(agent.id, 'ds1')!.syncError).toBeUndefined();
  });

  it('surfaces the failure through the API so the card can show it', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    await w.secrets.put('ds/ds1', 'PRIVATE-KEY');
    addRepo(w, agent.id);
    (w.provider as MockProvider).execResponses.set('sh', { code: 128, stdout: '', stderr: 'ERROR: Repository not found.' });
    await rebuildAgent(w.deps, agent.id);
    expect(w.store.getDataSource(agent.id, 'ds1')!.syncError).toMatch(/wasn't found/i);
  });
});

describe('AGENTS.md carries the install conventions, not TOOLS.md (HB-0397)', () => {
  const HEADING = '## Installing tools (managed by Hatchabot)';
  const section = (by = 'Hatchabot', body = '- **No root, no apt.**') => `## Installing tools (managed by ${by})\n\n<!-- ${by} rewrites this section on rebuild - keep your own notes outside it. -->\n\n${body}\n`;
  /** The agent's two files, as the container holds them: read with cat, written with base64, removed with rm. */
  const files = (p: MockProvider, init: { agents?: string; tools?: string; agentsUnreadable?: boolean; agentsWriteFails?: boolean }) => {
    const fs = new Map<string, string>();
    if (init.agents !== undefined) fs.set('AGENTS.md', init.agents);
    if (init.tools !== undefined) fs.set('TOOLS.md', init.tools);
    const writes: string[] = [];
    const real = p.execShell.bind(p);
    p.execShell = (async (ref: string, script: string, opts?: never) => {
      const name = /\/agent\/(AGENTS|TOOLS)\.md"/.exec(script)?.[1];
      if (!name) return real(ref, script, opts);
      const file = `${name}.md`;
      // The docs syncs' reads of AGENTS.md and TOOLS.md (readWholeCoreFile, HB-2061).
      if (WHOLE_TEXT_READ.test(script)) {
        if (file === 'AGENTS.md' && init.agentsUnreadable) return { code: 1, stdout: '', stderr: 'timed out' };
        return { code: 0, stdout: fs.get(file) ?? '', stderr: '' };
      }
      const b64 = /echo "([A-Za-z0-9+/=]+)" \| base64 -d/.exec(script)?.[1];
      if (b64 && file === 'AGENTS.md' && init.agentsWriteFails) return { code: 1, stdout: '', stderr: 'No space left on device' };
      if (b64) { fs.set(file, Buffer.from(b64, 'base64').toString('utf8')); writes.push(file); return { code: 0, stdout: '', stderr: '' }; }
      if (script.startsWith('rm -f ')) { fs.delete(file); writes.push(`rm ${file}`); return { code: 0, stdout: '', stderr: '' }; }
      return real(ref, script, opts);
    }) as typeof p.execShell;
    return { fs, writes };
  };
  const copies = (s = '') => s.split('\n').filter((l) => l === HEADING).length;
  const AGENTS = '# AGENTS.md - Your Workspace\n\n## Memory\n\nWrite it down.\n';

  it('a rebuild puts the section in AGENTS.md, which OpenClaw 2026.9 reads, and takes it out of TOOLS.md, keeping the agent\'s notes', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const { fs } = files(w.provider as MockProvider, { agents: AGENTS, tools: `# TOOLS.md - Local Notes\n\n### SSH\n\n- home-server -> 192.0.2.10\n\n${section()}` });
    await rebuildAgent(w.deps, agent.id);
    const agentsMd = fs.get('AGENTS.md')!;
    expect(copies(agentsMd)).toBe(1);
    expect(agentsMd).toContain('pip install --target ~/.openclaw/pylibs');
    expect(agentsMd).toContain('on-rebuild.sh');
    expect(agentsMd).toContain('Write it down.');
    expect(fs.get('TOOLS.md')).toBe('# TOOLS.md - Local Notes\n\n### SSH\n\n- home-server -> 192.0.2.10\n');
  });

  it('a TOOLS.md Hatchabot made, holding nothing else, is removed; none is made where there was none', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const made = files(w.provider as MockProvider, { agents: AGENTS, tools: `# TOOLS.md - Local Notes\n\n${section()}` });
    await rebuildAgent(w.deps, agent.id);
    expect(made.fs.has('TOOLS.md')).toBe(false);
    expect(copies(made.fs.get('AGENTS.md'))).toBe(1);
    const w2 = await world();
    const { agent: other } = await provisionAgent(w2.deps, INPUT);
    const none = files(w2.provider as MockProvider, { agents: AGENTS });
    await rebuildAgent(w2.deps, other.id);
    expect(none.fs.has('TOOLS.md')).toBe(false);
    expect(none.writes).not.toContain('TOOLS.md');
  });

  it('what OpenClaw\'s doctor merged into AGENTS.md: one copy, current, in place, without TOOLS.md\'s title', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    // Two OpenClaw versions' merges: each put TOOLS.md, title and all, under its heading.
    const merged = `# TOOLS.md - Local Notes\n\n${section('Hatchabot', 'old rules')}`;
    const doc = `${AGENTS}\n## Tools\n\n### Local notes (migrated from TOOLS.md)\n\n${merged}\n${merged}\n### SSH\n\n- home-server -> 192.0.2.10\n\n## Heartbeats\n\nCheck the list.\n`;
    const { fs } = files(w.provider as MockProvider, { agents: doc });
    await rebuildAgent(w.deps, agent.id);
    const out = fs.get('AGENTS.md')!;
    expect(copies(out)).toBe(1);
    expect(out).not.toContain('old rules');
    expect(out).not.toContain('# TOOLS.md - Local Notes');
    expect(out).toContain('### Local notes (migrated from TOOLS.md)');
    expect(out).toContain('### SSH\n\n- home-server -> 192.0.2.10');
    expect(out).toContain('## Heartbeats\n\nCheck the list.');
    expect(out.indexOf(HEADING)).toBeLessThan(out.indexOf('## Heartbeats'));
  });

  it('old copies under either name become one (review, 2026-09-29), and the rest of AGENTS.md stays', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const doc = `${AGENTS}\n${section('AgentClaw')}\n${section()}\n## Heartbeats\n\nCheck the list.\n\n${section()}`;
    const { fs } = files(w.provider as MockProvider, { agents: doc });
    await rebuildAgent(w.deps, agent.id);
    const out = fs.get('AGENTS.md')!;
    expect(copies(out)).toBe(1);
    expect(out).not.toContain('managed by AgentClaw');
    expect(out).toContain('Write it down.');
    expect(out).toContain('## Heartbeats\n\nCheck the list.');
  });

  it('once current, a rebuild writes neither file, and the section stays one', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const { writes, fs } = files(w.provider as MockProvider, { agents: AGENTS, tools: '# TOOLS.md - Local Notes\n\n### SSH\n\n- home-server -> 192.0.2.10\n' });
    await rebuildAgent(w.deps, agent.id);
    // The second pass settles the blank lines between sections appended on the first (replaceSection, as before).
    await rebuildAgent(w.deps, agent.id);
    const after = writes.length;
    await rebuildAgent(w.deps, agent.id);
    expect(writes.slice(after)).toEqual([]);
    expect(copies(fs.get('AGENTS.md'))).toBe(1);
  });

  it('an AGENTS.md that could not be read: TOOLS.md keeps the section, so the notes are never in neither', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const tools = `# TOOLS.md - Local Notes\n\n${section()}`;
    const { fs, writes } = files(w.provider as MockProvider, { agents: AGENTS, tools, agentsUnreadable: true });
    await rebuildAgent(w.deps, agent.id);
    expect(fs.get('TOOLS.md')).toBe(tools);
    expect(writes).toEqual([]);
  });

  it('AGENTS.md not written, with the heading only quoted in a fenced example: TOOLS.md keeps the section (HB-0397 review)', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const tools = `# TOOLS.md - Local Notes\n\n${section()}`;
    const quoted = `${AGENTS}\n\`\`\`\n${HEADING}\n\`\`\`\n`;
    const { fs, writes } = files(w.provider as MockProvider, { agents: quoted, tools, agentsWriteFails: true });
    await rebuildAgent(w.deps, agent.id);
    expect(fs.get('AGENTS.md')).toBe(quoted);
    expect(fs.get('TOOLS.md')).toBe(tools);
    expect(writes).toEqual([]);
  });

  it('leaves an AGENTS.md without old copies untouched', async () => {
    const { removeInstallSections } = await import('../src/openclaw/workspace.js');
    const doc = '# AGENTS.md\n\n## Tools\n\nSee TOOLS.md for installing tools.\n';
    expect(removeInstallSections(doc)).toBe(doc);
  });
});

describe('a pinned runtime image reaches docker', () => {
  it('provisions and rebuilds on the agent\'s own image, not the fleet default', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.setAgentImage(agent.id, 'hatchabot-runtime:candidate-x');
    await rebuildAgent(w.deps, agent.id);
    const spec = (w.provider as MockProvider).lastSpec!;
    expect(spec.image).toBe('hatchabot-runtime:candidate-x');
  });

  it('an unpinned agent leaves the image to the provider default', async () => {
    const w = await world();
    await provisionAgent(w.deps, INPUT);
    expect((w.provider as MockProvider).lastSpec!.image).toBeUndefined();
  });
});

describe('Discord rests behind the same door as Telegram', () => {
  it('pairing while nobody is admitted; allowlist once someone is; pairing again when the owner allows knocks', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    w.store.insertChannel({ id: 'cd', agentId: agent.id, kind: 'discord', accountId: '1', secretRef: 'z', deepLink: 'z', createdAt: 'now' });
    await w.secrets.put('z', 'discord-token');
    await rebuildAgent(w.deps, agent.id);
    let dc = (w.provider as MockProvider).lastSpec!.workspace.configPatch.discord!;
    expect(dc.dmPolicy).toBe('pairing'); // nobody on the list yet: reachable
    w.store.bindMemberIdentity(agent.id, agent.ownerId, 'discord', DISCORD_ID);
    await rebuildAgent(w.deps, agent.id);
    dc = (w.provider as MockProvider).lastSpec!.workspace.configPatch.discord!;
    expect(dc.dmPolicy).toBe('allowlist');
    expect(dc.allowFrom).toEqual(['123456789012345678']);
    w.store.setAllowKnocks(agent.id, true);
    await rebuildAgent(w.deps, agent.id);
    expect((w.provider as MockProvider).lastSpec!.workspace.configPatch.discord!.dmPolicy).toBe('pairing');
  });
});

describe('the memory cap reaches docker, the environment and AGENTS.md', () => {
  it('its own cap, else its class\'s, else the fleet default — and the agent is told', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const p = w.provider as MockProvider;
    expect(p.lastSpec!.memory).toBe('3g');
    expect(p.lastSpec!.env.HATCHABOT_MEMORY_CAP).toBe('3g');

    w.store.upsertAgentClass({ id: 'c1', ownerId: 'o', name: 'Quants', memoryCap: '6g' });
    w.store.setAgentClassIf(agent.id, w.store.getAgent(agent.id)?.classId ?? null, 'c1');
    p.execResponses.set('sh', { code: 0, stdout: '# K\n\n## Memory policy\n- old\n', stderr: '' });
    await rebuildAgent(w.deps, agent.id);
    expect(p.lastSpec!.memory).toBe('6g');
    expect(p.lastSpec!.env.HATCHABOT_MEMORY_CAP).toBe('6g');
    const agentsMd = p.execLog.filter((a) => a[0] === 'sh').map((a) => a[1]!).filter((x) => x.includes('base64 -d') && x.includes('AGENTS.md')).at(-1);
    const doc = agentsMd && Buffer.from(/echo "([A-Za-z0-9+/=]+)"/.exec(agentsMd)![1]!, 'base64').toString('utf8');
    expect(doc).toContain('## Memory budget');
    expect(doc).toContain('**6 GB**');

    w.store.setAgentMemoryCap(agent.id, '8g');
    await rebuildAgent(w.deps, agent.id);
    expect(p.lastSpec!.memory).toBe('8g');
  });
});

describe('memory checkpoint before a source-switch rebuild', () => {
  it('runs the summary turn on the old container before it is replaced', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const provider = w.provider as MockProvider;
    provider.execLog.length = 0;
    await rebuildAgent({ ...w.deps, checkpointMemory: true }, agent.id);
    // The checkpoint is an `openclaw agent -m <prompt>` exec naming the agent.
    const turn = provider.execLog.find((a) => a[0] === 'agent' && a.includes('-m'));
    expect(turn).toBeDefined();
    expect(turn!.join(' ')).toContain(agent.slug);
    expect(turn!.join(' ')).toMatch(/memory|MEMORY\.md/i);
  });

  it('does NOT run a checkpoint on an ordinary rebuild', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const provider = w.provider as MockProvider;
    provider.execLog.length = 0;
    await rebuildAgent(w.deps, agent.id); // no checkpointMemory
    expect(provider.execLog.some((a) => a[0] === 'agent' && a.includes('-m'))).toBe(false);
  });

  it('a failed checkpoint never blocks the rebuild', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const provider = w.provider as MockProvider;
    // Make the agent turn throw; the rebuild must still complete.
    const realExec = provider.exec.bind(provider);
    provider.exec = (async (ref: string, argv: string[]) => {
      if (argv[0] === 'agent' && argv.includes('-m')) throw new Error('model unreachable');
      return realExec(ref, argv);
    }) as any;
    const out = await rebuildAgent({ ...w.deps, checkpointMemory: true }, agent.id);
    expect(out.state).toBe('RUNNING');
  });
});

describe('checkpointMemory prompt is neutral (no false "about to reset")', () => {
  it('asks to save durable facts without claiming an imminent reset', async () => {
    const w = await world();
    const { agent } = await provisionAgent(w.deps, INPUT);
    const provider = w.provider as MockProvider;
    provider.execLog.length = 0;
    await checkpointMemory(provider, agent.runtimeRef!, agent.slug, () => {});
    const turn = provider.execLog.find((a) => a[0] === 'agent' && a.includes('-m'));
    const prompt = turn![turn!.indexOf('-m') + 1]!;
    expect(prompt).toMatch(/memory/i);
    expect(prompt).not.toMatch(/about to be reset/i); // honest for standalone use
  });
});
