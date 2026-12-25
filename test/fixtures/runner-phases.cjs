// Loaded only by the sandboxed runner and ledger. Docker reads the same fixture
// state as the API, including which host holds each agent's key after a move.
const { writeFileSync } = require('node:fs');
const current = '2026.9.8';
let runnerVersion = process.env.FIXTURE_SKIP === 'A' ? current : '2026.7.1';
const agents = [];
// The runner's docker reads its image's version from here from the first call (the copy check asks it first).
writeFileSync('runner-version', runnerVersion + '\n');

function updateKeys() {
  for (const [host, path] of [['local', 'hatchabot-data/embed/keys.json'], ['runner', 'runner-keys']]) {
    writeFileSync(path, JSON.stringify(agents.filter(a => a.hostId === host).map(a => a.id)) + '\n');
  }
}

global.fetch = async (url, options = {}) => {
  const path = new URL(url).pathname;
  const json = Response.json;
  if (path === '/v1/diagnostics') return json({ version: 'v2.209.0' });
  if (path === '/v1/security/posture') return json({ report: { limits: { remainingAgents: 3 } } });
  if (path === '/v1/hosts') return json([{ id: 'local', kind: 'local' }, { id: 'runner', kind: 'cloud', settings: { dockerHost: 'fixture' } }]);
  // The name Install image publishes, as the install answers it.
  if (path === '/v1/runtime/images') return json({ default: 'hatchabot-runtime:latest' });
  if (path === '/v1/hosts/runner/ping') return json({ reachable: true, hasImage: true, currentVersion: current, imageVersion: runnerVersion });
  if (path === '/v1/hosts/runner/install-image') {
    runnerVersion = current;
    // The runner's default image is this machine's now, as its docker answers it.
    writeFileSync('runner-version', runnerVersion + '\n');
    return json({ done: true, ok: true }, { status: 202 });
  }
  if (path === '/v1/ai-profiles') return json([{ id: 'profile' }]);
  if (path === '/v1/embedder') return json({ enabled: true, embedder: 'running', door: 'running' });
  if (path === '/v1/agents') {
    if (options.method !== 'POST') return json(agents);
    const { name, hostId } = JSON.parse(options.body);
    const id = 'agent' + (agents.length + 1);
    agents.push({ id, name, hostId, slug: id, runtimeRef: 'docker://' + id, state: 'RUNNING', events: [] });
    updateKeys();
    return json({ id });
  }
  const [, , , id, action] = path.split('/');
  const agent = agents.find(a => a.id === id);
  if (!agent) throw new Error('unexpected fixture request ' + url);
  if (action === 'move-host') {
    const { hostId } = JSON.parse(options.body);
    if (hostId === 'runner' && runnerVersion !== current) return json({ error: 'cannot read its data' }, { status: 409 });
    agent.hostId = hostId;
    agent.events.push('memory.reindex');
    updateKeys();
  } else if (action === 'events') return json(agent.events);
  else if (action === 'fs') {
    const name = new URL(url).searchParams.get('name');
    writeFileSync(id + '-note', name + '\n');
  } else if (action && action !== 'rebuild') throw new Error('unexpected fixture request ' + url);
  writeFileSync('runner-version', runnerVersion + '\n');
  return json(agent);
};
