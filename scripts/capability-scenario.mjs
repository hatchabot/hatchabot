// The owner-only preview uses the same settings, lock and passive read as a
// sweep. It neither records alerts nor sends a message or a search query.
import { UNREPORTED_SEARCH_ACTIVATION_RELEASE } from '../src/openclaw/releaseLabel.mjs';
import { pathToFileURL } from 'node:url';

export async function liveCapabilityChecks(api, id) {
  const roster = await api('/v1/agents');
  if (roster.status !== 200 || !Array.isArray(roster.json)) throw new Error('Could not read the agent list.');
  const eligible = roster.json.filter(a => a.role === 'owner' && !a.ops && a.state === 'RUNNING' && a.runtimeRef &&
    !a.hibernatedAt && !a.hostUnreachable && !a.busy && !a.migratedTo && (!id || a.id === id));
  eligible.sort((a, b) => Number(!!b.botUsername) - Number(!!a.botUsername));
  let incomplete;
  for (const agent of eligible) {
    const read = await api('/v1/agents/' + encodeURIComponent(agent.id) + '/health?capabilities=1');
    if (read.status !== 200 || !read.json?.checks || !('inventory' in read.json.checks) || !('memory' in read.json.checks) ||
        !('search' in read.json.checks)) throw new Error('The owner-scoped capability preview did not answer.');
    const checks = Object.entries(read.json.checks).map(([key, value]) => {
      if (key === 'search' && value === null && read.json.search && read.json.checks.searchInstalled === true && read.json.searchActivationUnreported === true) {
        return ['Search activation is unreported by OpenClaw ' + UNREPORTED_SEARCH_ACTIVATION_RELEASE, true, 'unknown'];
      }
      return [key.startsWith('tool.') ? 'added command on PATH' : key, value === true, value === false ? 'missing' : 'unknown'];
    });
    if (Object.values(read.json.checks).includes(false)) return checks;
    if (read.json.search && checks.every(([, ok]) => ok)) return checks;
    if (read.json.search !== null) incomplete ??= checks;
  }
  return incomplete;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { api, scenario, summary } = await import('./live-lib.mjs');
  const index = process.argv.indexOf('--agent');
  const checks = await liveCapabilityChecks(api, index >= 0 ? process.argv[index + 1] : undefined);
  if (!checks) console.log('SKIP: no eligible owned agent with an identifiable search expectation.');
  else {
    await scenario('Read the configured features of one running agent', async () => checks);
    process.exitCode = summary() ? 0 : 1;
  }
}
