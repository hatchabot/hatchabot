// Runs inside the running container. Only selected booleans and local command names
// leave it. In particular, config.get can contain credentials and other agents.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const strings = x => Array.isArray(x) && x.every(v => typeof v === 'string');
const name = x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/.test(x);

const maxResultBytes = 32 * 1024;
const maxAddedTools = 24;

function ask(args) {
  try {
    return JSON.parse(execFileSync('/usr/local/bin/node', ['/usr/local/bin/openclaw', ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 11_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    }));
  } catch { return undefined; }
}

function activeConfig(snapshot) {
  if (snapshot?.ok === false || snapshot?.error !== undefined || snapshot?.valid !== true || !object(snapshot.config)) return;
  if ('configRevisionHash' in snapshot || 'appliedConfigHash' in snapshot) {
    if (typeof snapshot.configRevisionHash !== 'string' || !snapshot.configRevisionHash || snapshot.configRevisionHash !== snapshot.appliedConfigHash) return;
  }
  return snapshot.config;
}

function errorPluginId(entry) {
  if (object(entry) && typeof entry.error === 'string' && typeof entry.id === 'string' && entry.id.length) return entry.id;
  if (typeof entry === 'string') return /^([\w-]+)(?::|$)/.exec(entry)?.[1];
}

function pluginError(errors, id) {
  return Array.isArray(errors) && errors.some(e => errorPluginId(e) === id);
}

function loadedPlugin(health, id) {
  const { loaded, errors } = health?.plugins ?? {};
  if (pluginError(errors, id)) return false;
  if (!strings(loaded)) return;
  if (!loaded.includes(id)) return false;
  if (Array.isArray(errors) && errors.every(errorPluginId)) return true;
}

function registryPlugins(inventory, requireComplete = true) {
  const rows = Array.isArray(inventory) ? inventory : inventory?.plugins;
  if (!Array.isArray(rows)) return;
  const named = rows.filter(p => object(p) && typeof p.id === 'string' && p.id.length);
  const diagnostics = inventory?.diagnostics;
  const discovered = diagnostics === undefined || (Array.isArray(diagnostics) &&
    diagnostics.every(d => d?.level === 'info' || d?.level === 'warn'));
  if (requireComplete && (named.length !== rows.length || !discovered)) return;
  return new Map(named.map(p => [p.id, p]));
}

function pluginInstalled(inventory, expected) {
  const complete = registryPlugins(inventory);
  return complete ? complete.has(expected) : registryPlugins(inventory, false)?.has(expected) || undefined;
}

function searchFacts(config, keys, inventory, expected, health, unreportedRelease) {
  const installed = loadedPlugin(health, expected) === true || pluginInstalled(inventory, expected);
  const facts = { searchInstalled: installed };
  const search = config?.tools?.web?.search;
  if (pluginError(health?.plugins?.errors, expected) || search?.enabled === false ||
      config?.plugins?.entries?.[expected]?.enabled === false) return { ...facts, search: false };
  if (!object(search)) return facts;
  const provider = search.provider ?? (keys.includes('BRAVE_API_KEY') ? 'brave' : undefined);
  const ambiguous = !search.provider && keys.some(key => key !== 'BRAVE_API_KEY');
  if (!name(provider) || ambiguous) return facts;
  if (loadedPlugin(health, expected) === true) return { ...facts, search: true };
  if (provider !== expected) return installed === false ? { ...facts, search: false } : facts;
  // On the pinned release health omits search providers even after successful
  // searches. Distinguish that documented omission from an unread gateway.
  const { loaded, errors } = health?.plugins ?? {};
  if (unreportedRelease && installed && strings(loaded) && !loaded.includes(provider) && Array.isArray(errors) && errors.every(errorPluginId)) {
    try {
      if (require('/usr/local/lib/node_modules/openclaw/package.json').version === unreportedRelease) facts.searchActivationUnreported = true;
    } catch { /* Unknown release. The live check still requires affirmative evidence. */ }
  }
  return facts;
}

function routed(config, slug, kind, accountId) {
  if (!Array.isArray(config?.bindings)) return;
  const agents = config.agents;
  let mine;
  if (object(agents?.entries)) mine = object(agents.entries[slug]);
  else if (Array.isArray(agents?.list) && agents.list.every(a => typeof a?.id === 'string')) mine = agents.list.some(a => a.id === slug);
  else return;
  const routes = config.bindings;
  if (!routes.every(b => typeof b?.agentId === 'string' && typeof b.match?.channel === 'string')) return;
  const accounts = config.channels?.[kind]?.accounts;
  if (!object(accounts)) return;
  const wanted = accountId.toLowerCase();
  const same = routes.filter(b => b.match.channel === kind);
  if (same.some(b => typeof b.match.accountId !== 'string')) return;
  const targets = same.filter(b => b.match.accountId.toLowerCase() === wanted);
  return mine && Object.keys(accounts).some(id => id.toLowerCase() === wanted) && targets.length > 0 &&
    targets.every(b => b.agentId === slug) && same.every(b => b.agentId !== slug || b.match.accountId.toLowerCase() === wanted);
}

function onPath(tool, agentPath) {
  const dirs = agentPath?.split(':');
  if (!agentPath || !dirs || dirs.length > 64 || !name(tool)) return;
  let unread = false;
  for (const dir of dirs) {
    try {
      const file = path.join(dir, tool);
      if (!fs.statSync(file).isFile()) continue;
      try { fs.accessSync(file, fs.constants.X_OK); return true; }
      catch (err) { if (err.code !== 'EACCES') unread = true; }
    } catch (err) { if (!['ENOENT', 'ENOTDIR'].includes(err.code)) unread = true; }
  }
  if (!unread) return false;
}

// A durable bin entry declares a tool even when its symlink broke. Libraries
// and arbitrary rebuild-hook commands have no declared executable name.
function addedTools(home) {
  if (!home) return;
  const tools = new Set();
  let visited = 0;
  for (const folder of ['.local/bin', '.npm-global/bin']) {
    const dir = path.join(home, folder);
    let handle;
    try {
      handle = fs.opendirSync(dir);
      let entry;
      while ((entry = handle.readSync())) {
        if (++visited > maxAddedTools) return;
        if (!name(entry.name)) continue;
        if (entry.isSymbolicLink() || entry.isFile()) tools.add(entry.name);
      }
    } catch (err) { if (err.code !== 'ENOENT') return; } finally { handle?.closeSync(); }
  }
  return [...tools].sort();
}

function toolPaths(wanted, home, agentPath) {
  const added = addedTools(home);
  const pieces = added ? { addedTools: added } : {};
  for (const tool of [...wanted, ...(added ?? [])]) pieces['tool.' + tool] = onPath(tool, agentPath);
  return pieces;
}

function connection(ch, accountId, configuredAccounts) {
  if (!object(ch)) return;
  const down = x => x.configured === false || x.running === false || x.connected === false ||
    (typeof x.lastError === 'string' && !!x.lastError);
  let account = ch;
  const wanted = accountId.toLowerCase();
  if (ch.accounts !== undefined) {
    let matches;
    if (Array.isArray(ch.accounts)) {
      if (!ch.accounts.every(a => object(a) && typeof a.accountId === 'string')) return;
      matches = ch.accounts.filter(a => a.accountId.toLowerCase() === wanted);
    } else if (object(ch.accounts)) {
      const rows = Object.entries(ch.accounts);
      if (!rows.every(([id, a]) => object(a) && (a.accountId === undefined || (typeof a.accountId === 'string' && a.accountId.toLowerCase() === id.toLowerCase())))) return;
      matches = rows.filter(([id]) => id.toLowerCase() === wanted).map(([, a]) => a);
    } else return;
    if (!matches.length) return false;
    if (matches.length !== 1) return;
    account = matches[0];
  } else if (ch.accountId !== undefined) {
    if (typeof ch.accountId !== 'string' || ch.accountId.toLowerCase() !== wanted) return;
  } else {
    if (!object(configuredAccounts)) return;
    const ids = Object.keys(configuredAccounts);
    if (ids.length !== 1 || ids[0].toLowerCase() !== wanted) return;
  }
  if (down(account)) return false;
  if (account.connected === true || (account.connected === undefined && account.running === true)) return true;
}

function healthPieces(input, health, config) {
  const pieces = {};
  for (const id of input.plugins) pieces['plugin.' + id] = loadedPlugin(health, id);
  for (const { kind, accountId } of input.channels) pieces['connected.' + kind] = connection(health?.channels?.[kind], accountId, config?.channels?.[kind]?.accounts);
  return pieces;
}

function observe(input, health, config, inventory, keys, paths) {
  const pieces = { ...paths, ...healthPieces(input, health, config) };
  if (input.search) Object.assign(pieces, searchFacts(config, keys, inventory, input.search, health, input.unreportedSearchRelease));
  // The keyed agent layout and the memory key moved together in 2026.8.
  const memory = object(config?.agents?.entries) ? config.memory?.search : Array.isArray(config?.agents?.list) ? config.agents.defaults?.memorySearch : undefined;
  if (name(memory?.provider)) pieces.memory = memory.provider === input.memory;
  for (const { kind, accountId } of input.channels) {
    pieces['route.' + kind] = routed(config, input.slug, kind, accountId);
  }
  return pieces;
}

function normalizeHealth(h, knownPlugins) {
  if (!object(h)) return { reachable: false, status: 'unreachable' };
  // Check all returns only fixed categories and known plugin IDs from the container.
  const lines = (values, category) => knownPlugins ? values.slice(0, 8).map(category) : values.map(String);
  const tg = h.channels?.telegram;
  const telegram = tg
    ? {
        connected: !!tg.connected,
        running: !!tg.running,
        lastError: typeof tg.lastError === 'string' ? (knownPlugins && tg.lastError ? 'Telegram reported an error' : tg.lastError) : null,
        reconnectAttempts: typeof tg.reconnectAttempts === 'number' ? tg.reconnectAttempts : 0,
        lastEventAt: typeof tg.lastEventAt === 'number' ? tg.lastEventAt : undefined,
        lastInboundAt: typeof tg.lastInboundAt === 'number' ? tg.lastInboundAt : undefined,
        lastOutboundAt: typeof tg.lastOutboundAt === 'number' ? tg.lastOutboundAt : undefined,
      }
    : undefined;
  const eventLoop = h.eventLoop
    ? { degraded: !!h.eventLoop.degraded, reasons: Array.isArray(h.eventLoop.reasons) ? lines(h.eventLoop.reasons, () => 'Event loop warning') : [] }
    : undefined;
  const pluginErrors = Array.isArray(h.plugins?.errors) ? lines(h.plugins.errors, e => {
    const id = errorPluginId(e);
    return knownPlugins.includes(id) ? id : 'Plugin error';
  }) : [];
  // Discord and Slack count too: a bot that lost its connection read healthy (review,
  // 2026-10-22). Only a stated `connected: false`; a report without it says nothing.
  const disconnected = ['discord', 'slack'].filter((k) => h.channels?.[k] && typeof h.channels[k] === 'object' && h.channels[k].connected === false);

  // Healthy needs evidence: its own verdict, or the event loop or channels
  // it reports on. An empty answer ({}) said nothing, and read as healthy (#113).
  const evidence = typeof h.ok === 'boolean' || !!eventLoop || (!!h.channels && typeof h.channels === 'object');
  const degraded =
    !evidence ||
    h.ok === false ||
    !!eventLoop?.degraded ||
    (telegram ? !telegram.connected : false) ||
    disconnected.length > 0 ||
    pluginErrors.length > 0;

  return {
    reachable: true,
    status: degraded ? 'degraded' : 'healthy',
    // Only echo the gateway's self-report when it actually made one — coercing a
    // missing value to false produced a contradictory {status:'healthy', ok:false}.
    ok: typeof h.ok === 'boolean' ? h.ok : undefined,
    eventLoop,
    telegram,
    pluginErrors,
    ...(disconnected.length ? { disconnected } : {}),
    checkedAt: typeof h.ts === 'number' ? h.ts : undefined,
  };
}

function run(input) {
  const health = ask(input.healthArgv);
  const config = activeConfig(ask(['gateway', 'call', 'config.get', '--params', '{}', '--json']));
  const { keys, home, agentPath, heldHash } = containerEnvironment();
  let expectedSearch;
  let ambiguous;
  if (input.searchPolicy && config) {
    const current = config.tools?.web?.search?.provider;
    const { mode } = searchSelection(input.searchPolicy, current, keys, heldHash);
    if (mode === 'custom') {
      if (typeof current === 'string') expectedSearch = current === 'brave' ? current : null;
    } else if (input.searchPolicy.awaitingFleetKey) {
      // The host could not read the current fleet key.
      expectedSearch = undefined;
    } else if (mode === 'duckduckgo') expectedSearch = mode;
    else {
      ambiguous = keys.some(key => key !== 'BRAVE_API_KEY');
      if (keys.includes('BRAVE_API_KEY')) expectedSearch = 'brave';
    }
    input.search = expectedSearch;
  }
  const inventory = input.needsBrave || (input.search && config) ? ask(['plugins', 'list', '--json']) : undefined;
  const pieces = observe(input, health, config, inventory, keys, toolPaths(input.tools, home, agentPath));
  if (input.needsBrave) pieces.braveInstalled = loadedPlugin(health, 'brave') === true || pluginInstalled(inventory, 'brave');
  const out = JSON.stringify({ ...pieces, expectedSearch, ambiguous, health: input.includeHealth ? normalizeHealth(health, [...input.plugins, 'brave', 'duckduckgo']) : undefined });
  console.log(Buffer.byteLength(out) <= maxResultBytes ? out : "{}");
}
module.exports = { normalizeHealth, registryPlugins, maxAddedTools, maxResultBytes, observe, activeConfig, healthPieces, toolPaths };
