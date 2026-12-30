import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Node } from '@oxc-project/types';
import { parseAst } from 'vite';
import { expect, it, vi } from 'vitest';
import { discordConnector } from '../src/channels/discord.js';
import * as docs from '../src/orchestrator/files/docsSync.js';
import * as apps from '../src/orchestrator/apps/appsAndSources.js';
import * as definition from '../src/orchestrator/definition/agentDefinition.js';
import * as sources from '../src/orchestrator/sources/aiSources.js';
import { routeFactoryStartup } from '../src/api/bootFactories.js';
import { currentBootId } from '../src/orchestrator/coordination/operations.js';
import * as machines from '../src/orchestrator/machines/machines.js';
import * as connections from '../src/orchestrator/google/connectionsAndAccess.js';
import * as backups from '../src/orchestrator/backups/backups.js';
import * as lifecycle from '../src/orchestrator/lifecycle/agentLifecycle.js';
import * as reach from '../src/orchestrator/reach/reach.js';
import * as snapshots from '../src/orchestrator/backups/agentSnapshots.js';
import * as records from '../src/orchestrator/lifecycle/agentRecords.js';
import * as auto from '../src/orchestrator/lifecycle/autoRebuilds.js';
import * as queues from '../src/orchestrator/lifecycle/rebuildQueue.js';
import * as power from '../src/orchestrator/lifecycle/power.js';
import * as recovery from '../src/orchestrator/lifecycle/operationsResume.js';
import * as consoles from '../src/orchestrator/console/consoles.js';
import * as browsers from '../src/orchestrator/console/agentBrowsers.js';
import * as gateway from '../src/orchestrator/console/consoleGate.js';
import * as panels from '../src/orchestrator/console/signInPanels.js';
import * as usage from '../src/orchestrator/usage/usageAndBudgets.js';
import { registerInstallSignIn } from '../src/api/routes.js';
import { areaBuilders, routeModule, routesPath, runtimeNode, walkRuntime } from './helpers/routeBuilders.js';
import { offline, testWorld } from './helpers/testWorld.js';
import { API } from 'typescript/unstable/sync';

const root = readFileSync('src/api/routes.ts', 'utf8');
const parse = (source: string) => parseAst(source, { lang: 'ts' });
function functionOf(source: string, name: string) {
  const fn = parse(source).body.map(n => n.type === 'ExportNamedDeclaration' ? n.declaration : n)
    .find(n => n?.type === 'FunctionDeclaration' && n.id?.name === name);
  if (fn?.type !== 'FunctionDeclaration' || !fn.body) throw new Error('Missing ' + name);
  return fn;
}

function walk(node: Node, visit: (node: Node) => boolean | void): void {
  if (visit(node) === false) return;
  for (const field of Object.values(node)) {
    for (const child of Array.isArray(field) ? field : [field]) {
      if (child && typeof child === 'object' && 'type' in child) walk(child, visit);
    }
  }
}

// Resolve each registrar to a value import whose module actually declares the
// exported function. A locally defined registerX can contain arbitrary policy.
function featureViolations(source: string): string[] {
  const registrars = new Set<string>();
  for (const imp of parse(source).body) {
    if (imp.type !== 'ImportDeclaration' || !imp.source.value.startsWith('./') || imp.importKind === 'type') continue;
    const names = imp.specifiers.filter(s => s.type === 'ImportSpecifier' && s.importKind !== 'type'
      && s.imported.type === 'Identifier' && /^register[A-Z]/.test(s.imported.name));
    if (!names.length) continue;
    const owner = readFileSync(resolve('src/api', imp.source.value.replace(/\.js$/, '.ts')), 'utf8');
    const declared = parse(owner).body.flatMap(n => n.type === 'ExportNamedDeclaration'
      && n.declaration?.type === 'FunctionDeclaration' ? [n.declaration.id?.name] : []);
    for (const s of names) {
      if (s.type === 'ImportSpecifier' && s.imported.type === 'Identifier' && declared.includes(s.imported.name)) registrars.add(s.local.name);
    }
  }
  const issues: string[] = [];
  const fn = functionOf(source, 'registerFeatures');
  for (const param of fn.params) walk(param, n => {
    if (n.type.startsWith('TS')) return false;
    if (n.type === 'Identifier' && registrars.has(n.name)) issues.push('shadowed registrar ' + n.name);
    if (n.type === 'AssignmentPattern' || (n.type === 'Property' && n.computed)) issues.push(source.slice(n.start, n.end));
  });
  for (const stmt of fn.body!.body) {
    if (stmt.type !== 'ExpressionStatement' || stmt.expression.type !== 'CallExpression') {
      issues.push(stmt.type);
      continue;
    }
    const { callee, arguments: args } = stmt.expression;
    if (callee.type !== 'Identifier' || !registrars.has(callee.name)) issues.push(source.slice(callee.start, callee.end));
    for (const arg of args) if (!reference(arg)) issues.push(source.slice(arg.start, arg.end));
  }
  return issues;
}

function reference(node: Node): boolean {
  const n = runtimeNode(node);
  return n.type === 'Identifier' || (n.type === 'MemberExpression' && !n.computed && reference(n.object));
}

function forwardedArgument(node: Node): boolean {
  const n = runtimeNode(node);
  if (reference(n) || n.type === 'Literal') return true;
  if (n.type === 'ObjectExpression') return n.properties.every(p => p.type === 'Property' && !p.computed && forwardedArgument(p.value));
  return n.type === 'ArrowFunctionExpression' && forwarding(n.body);
}

// A deferred port reads a reference or forwards one call with its arguments.
// Optional method calls, curried ports and a one-statement void adapter forward too.
function forwarding(node: Node): boolean {
  const n = runtimeNode(node);
  if (reference(n)) return true;
  switch (n.type) {
    case 'AwaitExpression': return forwarding(n.argument);
    case 'ChainExpression': return forwarding(n.expression);
    case 'UnaryExpression': return n.operator === 'void' && forwarding(n.argument);
    case 'BlockStatement': return !n.body.length || (n.body.length === 1 && forwarding(n.body[0]!));
    case 'ExpressionStatement': return forwarding(n.expression);
    case 'ReturnStatement': return !!n.argument && forwarding(n.argument);
    case 'CallExpression': {
      const callee = runtimeNode(n.callee);
      // An optional injected transport falls back to the global fetch at call time.
      const defaultPort = callee.type === 'LogicalExpression' && callee.operator === '??'
        && reference(callee.left) && reference(callee.right);
      return (reference(callee) || defaultPort || (callee.type === 'CallExpression' && forwarding(callee)))
        && n.arguments.every(forwardedArgument);
    }
    default: return false;
  }
}

// A callback can forward a port from an import or from the graph. Resolve
// bare calls so putting the forwarded decision elsewhere in routes.ts is visible.
function rootCallbackHelpers(source: string, name = 'buildRouteServices', path = routesPath): string[] {
  const builder = functionOf(source, name);
  const calls: number[] = [];
  walkRuntime(builder.body!, callback => {
    if (callback.type !== 'ArrowFunctionExpression' && callback.type !== 'FunctionExpression') return;
    if (callback.body) walkRuntime(callback.body, n => {
      if (n.type !== 'CallExpression') return;
      const callee = runtimeNode(n.callee);
      if (callee.type === 'Identifier') calls.push(callee.start);
    });
    return false;
  });
  const api = new API({ fs: { readFile: file => file === path ? source : undefined } });
  try {
    const project = api.updateSnapshot({ openFiles: [path] }).getDefaultProjectForFile(path);
    if (!project) throw new Error('Missing TypeScript project for routes.ts');
    return project.checker.getSymbolAtPosition(path, calls).flatMap(symbol => {
      const declaration = symbol?.valueDeclaration;
      if (!declaration || declaration.path !== path) return [];
      const node = declaration.resolve()!;
      return node.end <= builder.start || node.pos >= builder.end ? [symbol.name] : [];
    });
  } finally { api.close(); }
}

const areas = areaBuilders();

const inputs = new Set(['serviceIntervals', 'databaseDir', 'fleetDefaultImage', 'join', 'resolve', 'upEveryMs',
  'consultLimitsFromEnv', 'askTimeoutFromEnv', 'consoleSessionWatch', 'iconCompleterFor', 'serviceRestart',
  'reportVersion', 'latePorts', 'late.assertFilled', 'factoryStartup.assertComplete', 'late.fill', 'shutdown.onStop', 'shutdown.onDispose',
  'createAgentSettings', 'createBackups', 'createMachines', 'createConnectionsAndAccess',
  'shutdown.stopServices', 'shutdown.stopServiceOnce', 'lifecycleStop.add']);

function builderViolations(source: string, name = 'buildRouteServices', file = routesPath, discovered = areas): string[] {
  const issues: string[] = [];
  const syntax = new Set(['BlockStatement', 'VariableDeclaration', 'VariableDeclarator', 'ObjectPattern', 'ObjectExpression',
    'Property', 'Identifier', 'MemberExpression', 'Literal', 'SpreadElement', 'MetaProperty', 'ReturnStatement', 'ExpressionStatement']);
  const mod = routeModule(file, source);
  function factory(local: string) {
    const target = mod.areaTarget(local);
    if (target) return discovered.some(a => a.file === target.file && a.name === target.name);
    return /^create[A-Z]/.test(mod.imports.get(local)?.name ?? '');
  }
  const builder = mod.builder(name);
  if (builder.async) issues.push('async builder');
  walkRuntime(builder.body!, n => {
    const code = source.slice(n.start, n.end);
    if (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression') {
      if (!n.params.every(param => param.type === 'Identifier') || !n.body || !forwarding(n.body)) issues.push(code);
      return false;
    }
    if (n.type === 'NewExpression' || n.type === 'CallExpression') {
      const target = runtimeNode(n.callee);
      const callee = source.slice(target.start, target.end);
      if (!(n.type === 'NewExpression' ? callee === 'AbortController' : inputs.has(callee) || factory(callee))) issues.push(callee);
    } else if (!syntax.has(n.type) && !(n.type === 'LogicalExpression' && n.operator === '??')) issues.push(code);
  });
  return issues;
}

it('keeps the entry point and its startup sequence limited to wiring and boot actions', () => {
  const wiring = new Set(['BlockStatement', 'ReturnStatement', 'VariableDeclaration', 'VariableDeclarator',
    'Identifier', 'ExpressionStatement', 'AwaitExpression', 'CallExpression', 'MemberExpression', 'ArrowFunctionExpression']);
  for (const [name, calls] of Object.entries({
    registerInstallSignIn: ['withSignInAdmission', 'buildSignInServices', 'registerSignInPrelude', 'registerPublicAccess', 'registerAuth', 'openDoor'],
    registerRoutes: ['withRouteShutdown', 'startRoutes'],
    startRoutes: ['loadHeldTokens', 'registerCompression', 'shutdown.assertRunning', 'buildRouteServices', 'registerFeatures', 'app.after', 'startRouteBackgroundWork', 'services.acceptProviders'],
  })) {
    const issues: string[] = [];
    walk(functionOf(root, name).body!, n => {
      if (name === 'registerInstallSignIn' && (['ObjectPattern', 'ObjectExpression', 'Property', 'SpreadElement',
        'ChainExpression', 'Literal'].includes(n.type) || (n.type === 'LogicalExpression' && n.operator === '??'))) return;
      if (!wiring.has(n.type)) issues.push(n.type);
      if (n.type === 'CallExpression') {
        const callee = root.slice(n.callee.start, n.callee.end);
        if (!calls.includes(callee)) issues.push(callee);
      }
    });
    expect(issues, name).toEqual([]);
  }
});

it('leaves an interrupted image building when AI source construction fails', async () => {
  const w = testWorld();
  w.store.upsertDerivedImage({ name: 'fixture', tag: 'fixture:latest', base: 'base', dockerfile: '', createdBy: 'owner' });
  vi.spyOn(sources, 'createAiSources').mockImplementation(() => { throw Error('source construction'); });
  try {
    await expect(w.register()).rejects.toThrow('source construction');
    expect(w.store.getDerivedImage('fixture')?.status).toBe('BUILDING');
  } finally { vi.restoreAllMocks(); await w.f.close(); w.db.close(); }
});

it('lets backups check a restored agent during construction', async () => {
  const w = testWorld();
  const getAgent = vi.spyOn(w.store, 'getAgent');
  const build = backups.createBackups;
  vi.spyOn(backups, 'createBackups').mockImplementation(deps => {
    deps.afterStart('unknown-restored-agent');
    expect(getAgent).toHaveBeenCalledWith('unknown-restored-agent');
    return build(deps);
  });
  try { await (await w.register()).stop(); }
  finally { vi.restoreAllMocks(); await w.f.close(); w.db.close(); }
});

it('gives writable activity to records and the resulting records service to lifecycle', async () => {
  const w = testWorld();
  const activity = vi.spyOn(records, 'createRecordActivity');
  const factory = vi.spyOn(records, 'createAgentRecords');
  const life = vi.spyOn(lifecycle, 'createAgentLifecycle');
  try {
    const handle = await w.register();
    try {
      const deps = life.mock.calls[0]![0];
      expect(Object.keys(factory.mock.calls[0]![0]).sort()).toEqual([
        'store', 'operations', 'secrets', 'providerFor', 'trace', 'channel', 'hostGoing', 'connectorFor', 'dmChannelPeople',
        'parkArchivedChannels', 'forgetSettings', 'forgetConversations', 'kickProvision', 'provisionWhenFree',
        'inFlight', 'callOff', 'logError', 'warn',
      ].sort());
      expect(factory.mock.calls[0]![1]).toBe(activity.mock.results[0]!.value);
      expect(deps).not.toHaveProperty('activity');
      expect(deps.records).toBe(factory.mock.results[0]!.value);
      expect(handle.services.lifecycle.records).toBe(factory.mock.results[0]!.value);
    } finally { await handle.stop(); }
  } finally { vi.restoreAllMocks(); await w.f.close(); w.db.close(); }
});

it.each(['rebuilds', 'power', 'HTTP registration'])('stops completed lifecycle parts in order after a failure in %s', async stage => {
  const w = testWorld();
  const stopped: string[] = [];
  const fail = () => { throw Error(stage); };
  function track<T extends { stop(): void }>(name: string, part: T): T {
    return { ...part, stop: () => { stopped.push(name); part.stop(); } };
  }
  const makeQueue = queues.createRebuildQueue, makeRebuilds = auto.createAutoRebuilds;
  const makePower = power.createPower, makeReach = reach.createReach;
  vi.spyOn(queues, 'createRebuildQueue').mockImplementation(deps => track('queue', makeQueue(deps)));
  vi.spyOn(auto, 'createAutoRebuilds').mockImplementation(deps => stage === 'rebuilds' ? fail() : track('rebuilds', makeRebuilds(deps)));
  vi.spyOn(power, 'createPower').mockImplementation(deps => stage === 'power' ? fail() : track('power', makePower(deps)));
  vi.spyOn(reach, 'createReach').mockImplementation(deps => track('reach', makeReach(deps)));
  if (stage === 'HTTP registration') w.f.addHook('onRoute', fail);
  try {
    await expect(w.register()).rejects.toThrow(stage);
    expect(stopped).toEqual(stage === 'rebuilds' ? ['queue'] : stage === 'power'
      ? ['rebuilds', 'queue', 'reach'] : ['rebuilds', 'queue', 'power', 'reach']);
  } finally { vi.restoreAllMocks(); await w.f.close(); w.db.close(); }
});

it.each(['snapshot construction', 'interrupted image recovery'])('leaves the queued Google revocation untouched when %s fails', async stage => {
  const w = testWorld();
  const ref = 'connection/interrupted-boot';
  const oauthFetch = vi.fn(async () => new Response('{}'));
  await w.secrets.put(ref, 'fixture refresh value');
  w.store.recordConnectionCleanup({ secretRef: ref, kind: 'google', ownerId: 'owner', email: 'meal.planner@example.org', clientId: null });
  const fail = () => { throw new Error(stage); };
  const images = vi.spyOn(w.store, 'failInterruptedImageBuilds');
  if (stage === 'snapshot construction') vi.spyOn(snapshots, 'createAgentSnapshots').mockImplementation(fail);
  else images.mockImplementation(fail);
  vi.stubEnv('VITEST', undefined);
  vi.stubEnv('NODE_ENV', 'production');
  try {
    await expect(w.register({ oauthFetch })).rejects.toThrow(stage);
    expect(images).toHaveBeenCalledTimes(stage === 'snapshot construction' ? 0 : 1);
    expect(oauthFetch).not.toHaveBeenCalled();
    expect(w.store.connectionCleanup(ref)).toBeDefined();
    expect(await w.secrets.get(ref)).toBe('fixture refresh value');
  } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); await w.f.close(); w.db.close(); }
});

it.each([true, false])('orders Google and image recovery when their factories are built before snapshots (snapshots throw: %s)', async failSnapshots => {
  const w = testWorld();
  const makeBackups = vi.spyOn(backups, 'createBackups');
  const makeMachines = vi.spyOn(machines, 'createMachines');
  const makeGoogle = vi.spyOn(connections, 'createConnectionsAndAccess');
  try {
    // Obtain the actual services' inputs from route composition on this store.
    const handle = await w.register();
    const backupDeps = makeBackups.mock.calls[0]![0];
    const machineDeps = makeMachines.mock.calls[0]![0];
    const googleDeps = makeGoogle.mock.calls[0]![0];
    await handle.stop();
    w.store.upsertDerivedImage({ name: 'fixture', tag: 'fixture:latest', base: 'base', dockerfile: '', createdBy: 'owner' });
    const imageRecovery = vi.spyOn(w.store, 'failInterruptedImageBuilds');
    w.store.insertOperation({ id: 'build', kind: 'base-build', agentId: null, hostId: 'h1', bootId: 'previous',
      params: { tag: 'candidate', latest: 'fleet:latest' }, requestedAt: 'then', updatedAt: 'then', status: 'interrupted' });
    const read = w.store.connections.connectionCleanups.bind(w.store.connections);
    let buildAtFirstCleanup: ReturnType<typeof w.store.getOperation>;
    const tokens = vi.spyOn(w.store.connections, 'connectionCleanups').mockImplementationOnce((...args) => {
      buildAtFirstCleanup = w.store.getOperation('build');
      return read(...args);
    });
    const factoryStartup = routeFactoryStartup();
    const google = factoryStartup.createConnectionsAndAccess({ ...googleDeps, shutdown: undefined, sweepEveryMs: 60_000 });
    const machine = factoryStartup.createMachines(machineDeps);
    try {
      expect(w.store.getDerivedImage('fixture')?.status).toBe('BUILDING');
      expect(tokens).not.toHaveBeenCalled();
      if (failSnapshots) {
        vi.spyOn(snapshots, 'createAgentSnapshots').mockImplementation(() => { throw Error('snapshot failure'); });
        expect(() => factoryStartup.createBackups(backupDeps)).toThrow('snapshot failure');
        expect(w.store.getDerivedImage('fixture')?.status).toBe('BUILDING');
        expect(tokens).not.toHaveBeenCalled();
      } else {
        factoryStartup.createBackups(backupDeps).stop();
        expect(w.store.getDerivedImage('fixture')?.status).toBe('FAILED');
        expect(imageRecovery).toHaveBeenCalledBefore(tokens);
        expect(buildAtFirstCleanup).toMatchObject({ bootId: currentBootId(), step: 'checking-tags' });
      }
    } finally { google.stop(); machine.stop(); }
  } finally { vi.restoreAllMocks(); await w.f.close(); w.db.close(); }
});

it('builds snapshots, recovers images, checks token cleanups, subscribes to key retirement and reopens merges in order', async () => {
  const w = testWorld();
  const snapshot = vi.spyOn(snapshots, 'createAgentSnapshots');
  const images = vi.spyOn(w.store, 'failInterruptedImageBuilds');
  const tokens = vi.spyOn(w.store.connections, 'connectionCleanups');
  const keyRetirement = vi.spyOn(w.store.embedKeyListeners, 'add');
  const merges = vi.spyOn(w.store.memoryProposals, 'reopenInterruptedMerges');
  vi.stubEnv('VITEST', undefined);
  vi.stubEnv('NODE_ENV', 'production');
  try {
    const handle = await w.register();
    try {
      expect(snapshot).toHaveBeenCalledBefore(images);
      expect(images).toHaveBeenCalledBefore(tokens);
      expect(tokens).toHaveBeenCalledBefore(keyRetirement);
      expect(keyRetirement).toHaveBeenCalledBefore(merges);
    } finally { await handle.stop(); }
  } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); await w.f.close(); w.db.close(); }
});

const agent = { id: 'fixture', slug: 'fixture', ownerId: 'owner', name: 'Garden', state: 'STOPPED',
  aiProfileId: 'profile', hostId: 'host', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as const;

it('sends the records deletion notice to active linked members even if given another recipient', async () => {
  const w = testWorld();
  const factory = vi.spyOn(records, 'createAgentRecords');
  const dm = vi.fn(async () => true);
  const ref = 'channel/fixture/discord';
  await w.secrets.put(ref, 'fixture bot secret');
  try {
    const handle = await w.register({ connectors: { discord: { ...discordConnector(offline), dm } } });
    try {
      for (const status of ['active', 'revoked'] as const) {
        w.store.insertMembership({ id: status, agentId: agent.id, userId: status, role: 'user', status });
        w.store.bindMemberIdentity(agent.id, status, 'discord', status + '-chat');
      }
      const notify = factory.mock.calls[0]![0].dmChannelPeople;
      expect(await Reflect.apply(notify, undefined, [agent, 'discord', ref, 'Goodbye', ['unrelated-chat']])).toBe(1);
      expect(dm.mock.calls).toEqual([['fixture bot secret', 'active-chat', 'Goodbye']]);
    } finally { await handle.stop(); }
  } finally { factory.mockRestore(); await w.f.close(); w.db.close(); }
});

it("forwards only the agent ID from automatic rebuilds, only power's start check from power, and both recovery arguments", async () => {
  const w = testWorld();
  const buildQueue = queues.createRebuildQueue;
  const kick = vi.fn(() => true);
  vi.spyOn(queues, 'createRebuildQueue').mockImplementation(deps => ({ ...buildQueue(deps), kickRebuild: kick }));
  const automatic = vi.spyOn(auto, 'createAutoRebuilds');
  const starts = vi.spyOn(power, 'createPower');
  const recover = vi.spyOn(recovery, 'createOperationsResume');
  try {
    const handle = await w.register();
    try {
      const opts = { resume: { opId: 'fixture-operation', was: agent } };
      Reflect.apply(automatic.mock.calls[0]![0].kickRebuild, undefined, [agent.id, opts]);
      expect.soft(kick.mock.calls).toEqual([[agent.id]]);
      kick.mockClear();
      // Power's start passes its budget check to the queue, and a budget resume's check at its turn, and nothing else (HB-1705, HB-1717).
      const acceptStart = () => true, atTurn = () => true;
      Reflect.apply(starts.mock.calls[0]![0].kickRebuild, undefined, [agent.id, { acceptStart, atTurn, resume: opts.resume }]);
      expect.soft(kick.mock.calls).toEqual([[agent.id, { acceptStart, atTurn }]]);
      kick.mockClear();
      recover.mock.calls[0]![0].kickRebuild(agent.id, opts);
      expect(kick.mock.calls).toEqual([[agent.id, opts]]);
    } finally { await handle.stop(); }
  } finally { vi.restoreAllMocks(); await w.f.close(); w.db.close(); }
});

// A budget's resume carries only its authorization (HB-1709): never an owner's Start.
it('supplies usage with a start that carries only its budget authorization, and recovery with the start options', async () => {
  const w = testWorld();
  const buildPower = power.createPower;
  const start = vi.fn(async () => ({ ok: true }));
  vi.spyOn(power, 'createPower').mockImplementation(deps => ({ ...buildPower(deps), startStopped: start }));
  const buildUsage = usage.createUsageAndBudgets;
  const opts = { ownerAsked: true };
  const pause = { agentId: agent.id, month: '2026-01', scope: 'household', kind: 'pause', pausedAt: '2026-01-02' };
  const authorized = () => true;
  vi.spyOn(usage, 'createUsageAndBudgets').mockImplementation(deps => {
    Reflect.apply(deps.startStopped, undefined, [agent, { ...opts, authorized, pause }]);
    return buildUsage(deps);
  });
  const recover = vi.spyOn(recovery, 'createOperationsResume');
  try {
    const handle = await w.register();
    try {
      expect(start.mock.calls).toEqual([[agent, { authorized, pause }]]);
      Reflect.apply(recover.mock.calls[0]![0].startStopped, undefined, [agent, opts, 'extra']);
      expect(start.mock.calls).toEqual([[agent, { authorized, pause }], [agent, opts]]);
    } finally { await handle.stop(); }
  } finally { vi.restoreAllMocks(); await w.f.close(); w.db.close(); }
});

it('gives only the browser child the shared sweep as a separate argument', async () => {
  const w = testWorld();
  const consoleFactory = vi.spyOn(consoles, 'createConsoles');
  const queue = vi.spyOn(queues, 'createRebuildQueue');
  const sweep = vi.spyOn(browsers, 'createBrowserSweep');
  const browser = vi.spyOn(browsers, 'createAgentBrowsers');
  const gate = vi.spyOn(gateway, 'createConsoleGate');
  const signIn = vi.spyOn(panels, 'createSignInPanels');
  try {
    const handle = await w.register();
    try {
      const deps = consoleFactory.mock.calls[0]![0];
      expect(Object.keys(deps).sort()).toEqual(['shutdown', 'store', 'providerFor', 'trace', 'consoleImageCacheRoot',
        'providers', 'ensureAwake', 'cookieSignIn', 'signedInAs', 'publicGate', 'sessionOf', 'warn', 'browserSweepEveryMs'].sort());
      for (const child of [gate, signIn]) {
        expect(child.mock.calls).toEqual([[deps]]);
        expect(child.mock.calls[0]![0]).toBe(deps);
      }
      expect(browser.mock.calls).toEqual([[deps, sweep.mock.results[0]!.value]]);
      const currentSweep = vi.spyOn(handle.services.consoles.browsers, 'browsersNow').mockResolvedValue(undefined);
      await queue.mock.calls[0]![0].browsersNow(agent.id);
      expect(currentSweep.mock.calls).toEqual([[agent.id]]);

      const wake = vi.spyOn(handle.services.hibernation, 'ensureAwake').mockResolvedValue(agent);
      await deps.ensureAwake(agent, 'its console was opened');
      expect(wake.mock.calls).toEqual([[agent, 'its console was opened']]);
    } finally { await handle.stop(); }
  } finally { vi.restoreAllMocks(); await w.f.close(); w.db.close(); }
});

it('forwards the provider for app docs sync and only the agent for a definition sync', async () => {
  const w = testWorld();
  const buildDocs = docs.createDocsSync;
  const sync = vi.fn(async () => {});
  vi.spyOn(docs, 'createDocsSync').mockImplementation(deps => ({ ...buildDocs(deps), syncDocsHeld: sync }));
  const app = vi.spyOn(apps, 'createAppsAndSources');
  const def = vi.spyOn(definition, 'createAgentDefinition');
  try {
    const handle = await w.register();
    try {
      await Reflect.apply(app.mock.calls[0]![0].syncDocsHeld, undefined, [agent, w.provider, 'extra']);
      await Reflect.apply(def.mock.calls[0]![0].syncDocsHeld, undefined, [agent, w.provider]);
      expect(sync.mock.calls).toEqual([[agent, w.provider], [agent]]);
    } finally { await handle.stop(); }
  } finally { vi.restoreAllMocks(); await w.f.close(); w.db.close(); }
});

it('registers HTTP features only by calling their imported owners with the built graph', () => {
  expect(featureViolations(root)).toEqual([]);
});

it('rejects the recommendation hook if its implementation moves into the root', () => {
  const owner = readFileSync('src/api/usage/requestLedger.ts', 'utf8');
  const localHook = owner.slice(owner.indexOf('export function registerRecommendationTrace'));
  const moved = root.replace('createRequestLedger, registerRecommendationTrace', 'createRequestLedger') + '\n' + localHook;
  expect(featureViolations(moved)).toContain('registerRecommendationTrace');
});

it('keeps decisions and eager service actions out of synchronous construction', () => {
  expect(builderViolations(root)).toEqual([]);
  expect(builderViolations(root, 'buildSignInServices')).toEqual([]);
  for (const { file, name } of areas) {
    const source = readFileSync(file, 'utf8');
    expect(builderViolations(source, name, file), name).toEqual([]);
    expect(rootCallbackHelpers(source, name, file), name).toEqual([]);
  }
  expect(builderViolations('function buildRouteServices() { const records = store.listAgents(); }')).toContain('store.listAgents');
});

it.each(['EXPR satisfies Service', 'EXPR as Service', '<Service>EXPR', 'EXPR!'])(
  'checks the executable builder expression inside %s', wrapper => {
    const body = (code: string) => 'function buildRouteServices() { const x = (' + wrapper.replace('EXPR', code) + '); }';
    expect(builderViolations(body('later.read'))).toEqual([]);
    expect(builderViolations(body('store.listAgents()'))).toContain('store.listAgents');
  });

it('checks a decision in an API composition helper even when its name and import alias are unfamiliar', () => {
  const file = resolve('src/api/chat/example.ts');
  const source = `import { createChatServices as wire } from './chat/example.js';
    function buildRouteServices() { return wire(); }`;
  const helper = `import { createConsults } from '../../orchestrator/consult/consults.js';
    export function createChatServices() { return assembleChat(); }
    function assembleChat() { const consults = createConsults(); store.listAgents(); return consults; }`;
  const found = areaBuilders(routesPath, path => path === routesPath ? source : helper, ['buildRouteServices']);
  expect(found).toEqual([{ file, name: 'createChatServices' }, { file, name: 'assembleChat' }]);
  expect(builderViolations(source, 'buildRouteServices', routesPath, found)).toEqual([]);
  expect(found.flatMap(area => builderViolations(helper, area.name, area.file, found))).toEqual(['store.listAgents']);
});

it('rejects the previous chat reachability rule inside a wiring callback', () => {
  const previous = '(ownerId, agentId) => ownerChatRoutes(ownerChat, ownerId, agentId).length > 0';
  expect(builderViolations(root.replace('chatReaches: ownerNotes.chatReaches', 'chatReaches: ' + previous))).toContain(previous);
});

it('rejects moving the sign-in decision called by a wiring callback into the root', () => {
  const signIn = readFileSync('src/api/signIn/auth.ts', 'utf8');
  const policy = functionOf(signIn, 'localAccountsForMode');
  const moved = root.replace('import { localAccountsForMode, ', 'import { ') + '\n' + signIn.slice(policy.start, policy.end);
  expect(rootCallbackHelpers(root)).toEqual([]);
  expect(rootCallbackHelpers(root, 'buildSignInServices')).toEqual([]);
  expect(rootCallbackHelpers(moved)).toContain('localAccountsForMode');
});

it('passes API services explicitly across registration', () => {
  const decorations: string[] = [];
  const apiFiles = readdirSync('src/api', { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts'));
  for (const file of ['src/index.ts', ...apiFiles.map(file => 'src/api/' + file)]) {
    const source = readFileSync(file, 'utf8');
    walk(parse(source), n => {
      if (n.type !== 'MemberExpression') return;
      const key = n.property;
      if ((!n.computed && key.type === 'Identifier' && key.name === 'decorate') ||
          (n.computed && key.type === 'Literal' && key.value === 'decorate')) {
        decorations.push(file + ' ' + source.slice(n.start, n.end));
      }
    });
  }
  expect(decorations).toEqual([]);
});

it.each(['accounts', 'identity', 'password'] as const)('keeps the four former service properties off the composed Fastify instance in %s mode', async mode => {
  const w = testWorld();
  try {
    const auth = await registerInstallSignIn(w.f, { store: w.store, mode, secret: Buffer.alloc(32, 5),
      password: 'fixture password', env: { HATCHABOT_GCP_PROJECT: 'fixture-project' } });
    await w.register({ ...auth, authMode: mode });
    await w.f.ready();
    for (const name of ['principalFromCookieHeader', 'publicAccess', 'consoleSockets', 'publicAccessRecover']) {
      expect(name in w.f, name).toBe(false);
    }
  } finally { await w.f.close(); w.db.close(); }
});
