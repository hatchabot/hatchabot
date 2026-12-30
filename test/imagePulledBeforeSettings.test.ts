import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { newBootForTests, setStepHookForTests, SimulatedCrash } from '../src/orchestrator/coordination/operations.js';
import { renderRefusalOf, renderRefusedRecently } from '../src/orchestrator/coordination/renderRefusals.js';
import { imageToBuildOn } from '../src/orchestrator/provisioning/buildImage.js';
import { moveAgentToHost, resumeMoveHost } from '../src/orchestrator/transfer/moveHost.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { quietOperations } from './helpers/quietOperations.js';
import { as, makeWorld, seedRunningAgent, type World } from './support/world.js';

/**
 * HB-2226: a machine that does not have the runtime image yet. `docker run`
 * pulls it, but after the settings were written for an image nobody had read
 * (as for an OpenClaw from before 2026.8), and, for a Move or a Rebuild, with
 * the agent stopped. It is pulled first now, or the change is refused with
 * the agent left as it was.
 */
const IMAGE = `ghcr.io/family/runtime@sha256:${'a'.repeat(64)}`;
const VERSION = '2026.9.8';

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  setStepHookForTests(undefined);
  vi.restoreAllMocks();
  for (const c of closers.splice(0).reverse()) await c();
});

/** A daemon whose default is IMAGE, which it does not have; the registry has it, unless told otherwise. */
function without(provider: MockProvider, o: { published?: boolean; version?: string } = {}): MockProvider {
  provider.image = IMAGE;
  provider.tags = [];
  provider.notHere.add(IMAGE);
  if (o.published !== false) provider.publishedBases.add(IMAGE);
  provider.publishedInfo.set(IMAGE, { openclawVersion: o.version ?? VERSION });
  return provider;
}

async function world(): Promise<{ w: World; runner: MockProvider }> {
  const w = await makeWorld();
  closers.push(() => w.f.close());
  const runner = new MockProvider();
  runner.daemonId = async () => 'daemon-runner';
  w.providers.set('mock-runner', runner);
  w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock-runner', name: 'Garage', settings: {}, createdAt: 'now' });
  return { w, runner };
}

/** A new agent on the runner, its bot at hand. */
async function make(w: World): Promise<string> {
  await w.secrets.put('chan/garden', 'made-up-bot');
  w.channel.provision = async () => ({ accountId: 'gardenbot', secretRef: 'chan/garden', deepLink: 'https://t.me/gardenbot' });
  w.channel.release = async () => {};
  const made = await post(w, '/v1/agents', { name: 'Garden', persona: 'helps in the garden', aiProfileId: 'p1', hostId: 'h2' });
  expect(made.statusCode, made.body).toBeLessThan(300);
  return made.json().id;
}

const post = (w: World, url: string, payload: object = {}) => w.f.inject({ method: 'POST', url, headers: as(), payload });
const versionWritten = (p: MockProvider) => p.lastSpec?.workspace.configPatch.openclawVersion;
const refusal = (on: string) => `The runtime image ${IMAGE} is not on ${on}, and it could not be pulled there: pull access denied for ${IMAGE}. Pull it there by hand (docker pull ${IMAGE}), then try again.`;

describe('an agent on a machine that does not have its image yet (HB-2226)', () => {
  it('a new agent: pulled before its settings are written, which are for the OpenClaw it has; its Setup log says so', async () => {
    const { w, runner } = await world();
    without(runner);
    const id = await make(w);
    await vi.waitFor(() => expect(w.store.getAgent(id)?.state).toBe('RUNNING'), { timeout: 5000 });
    expect(runner.pulled).toEqual([IMAGE]);
    expect(versionWritten(runner)).toBe(VERSION);
    expect(w.store.listEvents([id], 100).find((e) => e.event === 'image.pulling')?.detail).toMatchObject({ image: IMAGE, on: 'Garage' });
  });

  it('a new agent whose image cannot be pulled fails with the machine, the image and what to run, and nothing is made', async () => {
    const { w, runner } = await world();
    without(runner, { published: false });
    const provision = vi.spyOn(runner, 'provision');
    const id = await make(w);
    await vi.waitFor(() => expect(w.store.getAgent(id)?.state).toBe('FAILED'), { timeout: 5000 });
    expect(w.store.getAgent(id)?.stateReason).toBe(refusal('Garage'));
    expect(provision).not.toHaveBeenCalled();
  });

  it('a move: pulled there while the agent still runs here, then its settings are written for it', async () => {
    const { w, runner } = await world();
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    without(runner);
    const stop = vi.spyOn(w.provider, 'stop');
    const pull = runner.pullIfMissing.bind(runner);
    const during: string[] = [];
    runner.pullIfMissing = async (...a) => {
      const got = await pull(...a);
      if (got.pulled) during.push((await w.provider.status(ref)).phase, String(stop.mock.calls.length));
      return got;
    };
    const res = await post(w, `/v1/agents/${id}/move-host?wait=1`, { hostId: 'h2' });
    expect(res.statusCode, res.body).toBe(200);
    expect(during).toEqual(['running', '0']);
    expect(versionWritten(runner)).toBe(VERSION);
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h2', state: 'RUNNING' });
  });

  it.each([
    ['cannot be pulled', { published: false }, `${refusal('Garage')} The agent stays on box, as it was.`],
    ['is an OpenClaw that cannot read its data', { version: '2026.7.1' }, /runs OpenClaw 2026\.9\.8; Garage would run 2026\.7\.1, which cannot read its data\. It stays on .+, as it was\. Copy this machine's image there first/],
  ] as const)('a move onto an image that %s is refused with the agent running and its pin kept', async (_why, o, words) => {
    const { w, runner } = await world();
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    w.store.setAgentImage(id, 'hatchabot-runtime:trial');
    w.provider.tags = [{ tag: 'hatchabot-runtime:trial', imageId: 'image-trial', openclawVersion: VERSION }];
    w.provider.info = async () => ({ imageId: 'image-trial', openclawVersion: VERSION });
    without(runner, o);
    const stop = vi.spyOn(w.provider, 'stop');
    const res = await post(w, `/v1/agents/${id}/move-host?wait=1`, { hostId: 'h2', dropPin: true });
    expect(res.statusCode, res.body).toBe(400);
    if (typeof words === 'string') expect(res.json().error.replace(w.store.getHost('h1')!.name, 'box')).toBe(words);
    else expect(res.json().error).toMatch(words);
    expect(stop).not.toHaveBeenCalled();
    expect((await w.provider.status(ref)).phase).toBe('running');
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', state: 'RUNNING', image: 'hatchabot-runtime:trial' });
    expect(w.store.listOperations([id])[0]).toMatchObject({ kind: 'move-host', status: 'failed' });
  });

  it('a move judges the agent again after the pull, and its undo puts back what it was then', async () => {
    const { w, runner } = await world();
    const id = await seedRunningAgent(w);
    without(runner);
    const pull = runner.pullIfMissing.bind(runner);
    // A budget stops it and its model changes while the image comes.
    runner.pullIfMissing = async (...a) => {
      const got = await pull(...a);
      if (got.pulled) { await w.provider.stop(w.store.getAgent(id)!.runtimeRef!); w.store.setAgentState(id, 'STOPPED'); w.store.setAgentApplied(id, 'p1', 'claude-changed'); }
      return got;
    };
    const res = await post(w, `/v1/agents/${id}/move-host?wait=1`, { hostId: 'h2' });
    expect(res.statusCode, res.body).toBe(200);
    // Not started there: it no longer ran when its move began to stop it.
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h2', state: 'STOPPED' });
    expect(w.store.listOperations([id])[0]!.params).toMatchObject({ wasRunning: false, appliedBefore: { model: 'claude-changed' } });
  });

  it.each(['folder', 'source'] as const)('a move is refused when its %s changed during the pull, nothing stopped', async (what) => {
    const { w, runner } = await world();
    const id = await seedRunningAgent(w);
    w.store.insertAIProfile({ id: 'p2', ownerId: w.owner, name: 'Other', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    without(runner);
    const stop = vi.spyOn(w.provider, 'stop');
    const pull = runner.pullIfMissing.bind(runner);
    runner.pullIfMissing = async (...a) => {
      const got = await pull(...a);
      if (what === 'folder') w.store.insertDataSource({ id: 'notes', agentId: id, kind: 'folder', access: 'ro', mountName: 'notes', hostPath: '/srv/notes', createdAt: 'now' });
      else w.db!.prepare("UPDATE agents SET ai_profile_id = 'p2' WHERE id = ?").run(id);
      return got;
    };
    const res = await post(w, `/v1/agents/${id}/move-host?wait=1`, { hostId: 'h2' });
    expect(res.statusCode, res.body).toBe(400);
    expect(stop).not.toHaveBeenCalled();
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', state: 'RUNNING' });
  });

  it('a move is refused when a rebuild was queued during the pull', async () => {
    const { w, runner } = await world();
    const id = await seedRunningAgent(w);
    without(runner);
    let waiting = false;
    const pull = runner.pullIfMissing.bind(runner);
    runner.pullIfMissing = async (...a) => { const got = await pull(...a); waiting = true; return got; };
    const stop = vi.spyOn(w.provider, 'stop');
    w.provider.daemonId = async () => 'daemon-here';
    await expect(moveAgentToHost({ store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, afterStart: () => {},
      source: w.provider, target: runner, sleep: async () => {}, rebuildWaiting: () => waiting }, id, 'h2')).rejects.toThrow('A rebuild of this agent is not over yet.');
    expect(stop).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'cloud', name: 'Garage' }, 'is not on Garage, and it could not be pulled there: pull access denied for hatchabot-runtime:latest. Put it there first (Settings → Hosts → Check, then Install image), then try again.'],
    [{ kind: 'local', name: 'box' }, 'is not on this machine, and it could not be pulled there: pull access denied for hatchabot-runtime:latest. Build it first (Settings → Advanced → Runtime images), then try again.'],
  ] as const)('an image built here, which no registry has, is not one to pull by hand (%j)', async (host, words) => {
    const p = new MockProvider();
    p.image = 'hatchabot-runtime:latest';
    p.notHere.add('hatchabot-runtime:latest').add('hatchabot-runtime:trial');
    await expect(imageToBuildOn(p, host, undefined, () => {})).rejects.toMatchObject({ userMessage: `The runtime image hatchabot-runtime:latest ${words}` });
    await expect(imageToBuildOn(p, host, 'hatchabot-runtime:trial', () => {})).rejects.toMatchObject({ userMessage: expect.stringMatching(/\. Build it there first, or put the agent back on the default image, then try again\.$/) });
  });

  it('a restart during a move\'s pull ends the move with nothing changed', async () => {
    const { w, runner } = await world();
    const id = await seedRunningAgent(w);
    without(runner);
    runner.pullIfMissing = async () => { throw new SimulatedCrash(); };
    await post(w, `/v1/agents/${id}/move-host?wait=1`, { hostId: 'h2' }).catch(() => undefined);
    const op = w.store.listOperations([id])[0]!;
    expect(op).toMatchObject({ kind: 'move-host', status: 'running' });
    newBootForTests();
    await resumeMoveHost({ store: w.store, operations: quietOperations(w.store), secrets: w.secrets, afterStart: () => {}, sleep: async () => {},
      providerForHost: (h: string) => (h === 'h2' ? runner : w.provider) } as never, op.id);
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'failed', outcome: 'The move was interrupted before it changed anything.' });
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', state: 'RUNNING' });
  });

  it('a rebuild: pulled while the agent still runs, then its settings are written for it', async () => {
    const { w } = await world();
    const id = await seedRunningAgent(w, { id: 'pulled' });
    const stop = vi.spyOn(w.provider, 'stop');
    without(w.provider);
    const pull = w.provider.pullIfMissing.bind(w.provider);
    const stops: number[] = [];
    w.provider.pullIfMissing = async (...a) => { const got = await pull(...a); if (got.pulled) stops.push(stop.mock.calls.length); return got; };
    await post(w, `/v1/agents/${id}/rebuild`);
    await w.routes!.services.lifecycle.queue.inFlight(id);
    expect(w.store.listOperations([id])[0]).toMatchObject({ kind: 'rebuild', status: 'succeeded' });
    expect(stops).toEqual([0]);
    expect(versionWritten(w.provider)).toBe(VERSION);
  });

  it('a rebuild whose image cannot be pulled is refused, and the agent keeps running', async () => {
    const { w } = await world();
    const id = await seedRunningAgent(w, { id: 'refused' });
    const ref = w.store.getAgent(id)!.runtimeRef!;
    without(w.provider, { published: false });
    const stop = vi.spyOn(w.provider, 'stop');
    const provision = vi.spyOn(w.provider, 'provision');
    await post(w, `/v1/agents/${id}/rebuild`);
    await w.routes!.services.lifecycle.queue.inFlight(id);
    expect(w.store.listOperations([id])[0]).toMatchObject({ kind: 'rebuild', status: 'failed', outcome: expect.stringContaining(refusal('this machine')) });
    expect(stop).not.toHaveBeenCalled();
    expect(provision).not.toHaveBeenCalled();
    expect((await w.provider.status(ref)).phase).toBe('running');
    expect(w.store.getAgent(id)?.state).toBe('RUNNING');
  });
});

describe('a rebuild whose image has to be pulled, in the queue (HB-2226)', () => {
  it('Retry of a failed agent that owes its rebuild says why it was refused now, on its operation and its card', async () => {
    const { w } = await world();
    const id = await seedRunningAgent(w, { id: 'retried' });
    w.store.setAgentState(id, 'FAILED', 'Made-up old reason.');
    w.store.setRebuildOnStart(id, '2026-12-28T00:00:00.000Z');
    without(w.provider, { published: false });
    expect((await post(w, `/v1/agents/${id}/provision`)).statusCode).toBe(202);
    await w.routes!.services.lifecycle.queue.inFlight(id);
    expect(w.store.listOperations([id])[0]).toMatchObject({ kind: 'rebuild', status: 'failed', outcome: `Not rebuilt: ${refusal('this machine')}` });
    expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', stateReason: refusal('this machine') });
  });

  it('slow pulls hold up no other agent that saves its conversation first', async () => {
    const { w, runner } = await world();
    without(runner);
    let done!: () => void;
    const gate = new Promise<void>((r) => { done = r; });
    const pull = runner.pullIfMissing.bind(runner);
    let pulling = 0;
    runner.pullIfMissing = async (...a) => { if (runner.notHere.has(IMAGE)) { pulling++; await gate; } return pull(...a); };
    const queue = w.routes!.services.lifecycle.queue;
    for (const id of ['one', 'two', 'three', 'four']) await seedRunningAgent(w, { id, slug: id, name: id, accountId: `${id}bot` });
    for (const id of ['one', 'two', 'three']) {
      const { runtimeRef } = await runner.provision({ agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} } as never);
      await runner.start(runtimeRef);
      w.store.setAgentHost(id, 'h2');
      w.store.setAgentRuntimeRef(id, runtimeRef);
    }
    try {
      for (const id of ['one', 'two', 'three', 'four']) expect(queue.kickRebuild(id, { checkpoint: true })).toBe(true);
      await queue.inFlight('four');
      expect(pulling).toBe(3);
      expect(w.store.listOperations(['four'])[0]).toMatchObject({ status: 'succeeded' });
    } finally { done(); }
    await Promise.all(['one', 'two', 'three'].map((id) => queue.inFlight(id)));
    for (const id of ['one', 'two', 'three']) expect(w.store.listOperations([id])[0]).toMatchObject({ status: 'succeeded' });
  });

  it('an image that cannot be had is asked for once, before its turn: a pull that fails slowly holds up nobody', async () => {
    const { w } = await world();
    const id = await seedRunningAgent(w, { id: 'refused' });
    without(w.provider);
    w.provider.publishedBases.clear();
    const pull = w.provider.pullIfMissing.bind(w.provider);
    let asked = 0;
    w.provider.pullIfMissing = async (...a) => { asked++; return pull(...a); };
    const { queue } = w.routes!.services.lifecycle;
    expect(queue.kickRebuild(id, { checkpoint: true })).toBe(true);
    await queue.inFlight(id);
    expect(asked).toBe(1);
    expect(renderRefusalOf(id)).toBe(refusal('this machine'));
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
  });

  it('a runner that drops off during the pull is asked again soon, not in six hours, and nobody is told to pull by hand', async () => {
    const { w } = await world();
    const id = await seedRunningAgent(w, { id: 'dropped' });
    without(w.provider);
    w.provider.pullIfMissing = async () => ({ image: IMAGE, pulled: false, problem: 'its Docker stopped answering during the pull', unanswered: true });
    await post(w, `/v1/agents/${id}/rebuild`);
    await w.routes!.services.lifecycle.queue.inFlight(id);
    expect(renderRefusalOf(id)).toBe(`The runtime image ${IMAGE} is not on this machine, and its Docker stopped answering during the pull. Try again when it answers.`);
    expect(renderRefusedRecently(id)).toBe(false);
    // One the registry refuses is not tried again soon.
    w.provider.publishedBases.clear();
    delete (w.provider as { pullIfMissing?: unknown }).pullIfMissing;
    await post(w, `/v1/agents/${id}/rebuild`);
    await w.routes!.services.lifecycle.queue.inFlight(id);
    expect(renderRefusedRecently(id)).toBe(true);
  });
});

describe('the pull itself, by docker (HB-2226)', () => {
  /** A docker that has no image until it pulls one: `inspect` and `pull` are what those two do. */
  function docker(image: string, pull: string, inspect = 'echo "Error response from daemon: No such image: $5" >&2; exit 1') {
    const dir = mkdtempSync(join(tmpdir(), 'hb-pull-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const log = join(dir, 'argv.log');
    const bin = join(dir, 'docker');
    writeFileSync(log, '');
    writeFileSync(bin, `#!/bin/bash
printf '%s\\n' "$*" >> '${log}'
case "$1 $2" in
  "image inspect") if [ -e '${dir}/here' ]; then echo 'sha256:abc|${VERSION}|||||'; else ${inspect}; fi ;;
  "pull --quiet") ${pull.replaceAll('HERE', `${dir}/here`)} ;;
  "version --format") [ ! -e '${dir}/here.gone' ] || exit 1 ;;
esac
`);
    chmodSync(bin, 0o755);
    const provider = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image });
    return { provider, pulls: () => readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('pull ')) };
  }

  it('pulls the image it does not have, by the name it has, and only once', async () => {
    const { provider, pulls } = docker(IMAGE, 'touch HERE');
    expect(await provider.currentImageInfo()).toEqual({});
    const told: string[] = [];
    expect(await provider.images.pullIfMissing(undefined, (i) => told.push(i))).toEqual({ image: IMAGE, pulled: true });
    expect((await provider.currentImageInfo()).openclawVersion).toBe(VERSION);
    expect(await provider.images.pullIfMissing(undefined, (i) => told.push(i))).toEqual({ image: IMAGE, pulled: false });
    expect(pulls()).toEqual([`pull --quiet ${IMAGE}`]);
    expect(told).toEqual([IMAGE]);
  });

  it('says why a pull failed, in docker\'s last line', async () => {
    const { provider } = docker('hatchabot-runtime:latest', 'echo "Using default tag" >&2; echo "Error response from daemon: pull access denied for hatchabot-runtime" >&2; exit 1');
    expect(await provider.images.pullIfMissing()).toEqual({ image: 'hatchabot-runtime:latest', pulled: false, problem: 'Error response from daemon: pull access denied for hatchabot-runtime' });
  });

  it('tells a pull its Docker went away in from one the registry refused', async () => {
    const { provider } = docker(IMAGE, 'touch HERE.gone; echo "Connection to old-laptop closed by remote host." >&2; exit 255');
    expect(await provider.images.pullIfMissing()).toEqual({ image: IMAGE, pulled: false, problem: 'its Docker stopped answering during the pull', unanswered: true });
  });

  it('pulls nothing while Docker does not answer, nor a name that is no image', async () => {
    const down = docker(IMAGE, 'touch HERE', 'echo "Cannot connect to the Docker daemon" >&2; exit 1');
    expect(await down.provider.images.pullIfMissing()).toEqual({ image: IMAGE, pulled: false });
    const odd = docker('-v', 'touch HERE');
    expect(await odd.provider.images.pullIfMissing()).toEqual({ image: '-v', pulled: false });
    expect([...down.pulls(), ...odd.pulls()]).toEqual([]);
  });
});
