#!/usr/bin/env node
/**
 * Core features on a new agent, each one USED through the agent's running
 * gateway, the way a conversation uses it (HB-1600). The other live tests ask
 * whether a thing is there (a plugin file, a setting) or ask a new `openclaw`
 * process; this one is what would have caught new agents searching through a
 * provider that refused them for weeks (HB-1597).
 *
 *   node_modules/.bin/tsx scripts/core-scenarios.mjs [--keep]
 *   (scripts/live.mjs runs it: node scripts/live.mjs run core-features)
 *
 * It makes one web-only agent the ordinary way, so the agent gets the fleet's
 * Brave key when there is one, and removes it at the end. It costs one search
 * query (Brave's, with a key) and one model turn. Made-up content only.
 *
 *   C1 its web search is answered by the provider it was built for
 *   C2 it reads a public web page
 *   C3 its memory search tool finds a note by meaning
 *   C4 every plugin its working depends on is on it
 *   C5 one model turn reads and writes a file with its tools
 *   C6 resetting that conversation saves an excerpt from the turn
 */
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { checkpointEligible, releaseModules } from './live.mjs';
import { api, cleanupAgents, createAgent, gatewayTool, inAgent, log, requireRoom, scenario, summary, workspaceOf } from './live-lib.mjs';
import { CORE_PAGE, corePageChecks, coreSearchChecks, fleetSearchProvider, judgePlugins } from './core-live-helpers.mjs';

const PREFIX = 'core-live';
const keep = process.argv.includes('--keep');
const nonce = randomBytes(4).toString('hex');
const inShell = (agent, script, ms = 60_000) => inAgent(agent, ['sh', '-c', script], ms);

async function agentSearch(agent) {
  const key = await inShell(agent, '[ -n "${BRAVE_API_KEY:-}" ] && echo yes || echo no');
  const setting = await inAgent(agent, ['node', '-e', `
    try {
      const c = JSON.parse(require('fs').readFileSync('/home/node/.openclaw/openclaw.json', 'utf8'));
      const p = c.tools?.web?.search?.provider;
      if (p !== undefined && (typeof p !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(p))) process.exit(1);
      process.stdout.write(p ?? '');
    } catch { process.exit(1); }
  `], 60_000);
  return { configured: setting.code === 0 ? setting.out.trim() : undefined, braveKey: key.code === 0 && key.out.trim() === 'yes' };
}

/** Whether DuckDuckGo answers this agent with its page for automated traffic: HTTP 202, as Hatchabot's own check of it reads. */
async function ddgTurnedAway(agent) {
  const r = await inAgent(agent, ['node', '-e', `
    fetch('https://html.duckduckgo.com/html/?q=weather%20forecast', { headers: { 'user-agent': 'Mozilla/5.0 (Hatchabot)' }, signal: AbortSignal.timeout(15000) })
      .then((r) => process.stdout.write('ddg ' + r.status), () => process.stdout.write('ddg none'));
  `], 60_000);
  return r.code === 0 && /^ddg 202$/m.test(r.out);
}

export async function coreWebScenarios(agent, expected, readFleet = () => fleetSearchProvider(api), readAgent = agentSearch, gateway = gatewayTool, turnedAway = ddgTurnedAway) {
  let braveKey;
  await scenario('C1 its web search uses the fleet provider', async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const settings = await readAgent(agent);
      braveKey = settings.braveKey;
      const configured = expected === 'brave' ? settings.configured === '' && braveKey : settings.configured === 'duckduckgo';
      const checks = configured
        ? await coreSearchChecks(await gateway(agent, 'web_search', { query: 'weather forecast', count: 3 }), expected, () => turnedAway(agent))
        : [[`its config selects ${expected}`, false, 'the agent has a different or unreadable search setting']];
      const current = await readFleet();
      if (current === expected) return checks;
      log(`Fleet search changed to ${current}; retrying C1.`);
      expected = current;
    }
    throw new Error('The fleet search selection kept changing. Rerun core-features.');
  });
  await scenario('C2 it reads a public web page', async () => {
    return corePageChecks(await gateway(agent, 'web_fetch', { url: CORE_PAGE }));
  });
  return braveKey;
}

// OpenClaw's session-memory handler writes in the background. A second reset
// within the minute gets a numeric suffix. Only return filenames from the agent.
const memoryProbe = String.raw`
  const fs = require('node:fs'), path = require('node:path');
  const [dir, prior, phrase, sessionId] = process.argv.slice(1);
  let files;
  try { files = fs.readdirSync(dir); } catch (e) { if (e.code !== 'ENOENT') throw e; files = []; }
  files = files.filter(f => /^\d{4}-\d{2}-\d{2}-\d{4}(?:-\d+)?\.md$/.test(f));
  if (!prior) console.log(JSON.stringify(files));
  else {
    const before = new Set(JSON.parse(prior));
    console.log(JSON.stringify(files.find(f => {
      if (before.has(f)) return false;
      const note = fs.readFileSync(path.join(dir, f), 'utf8');
      const [header, excerpt] = note.split('\n## Conversation Summary\n');
      return header.startsWith('# Session: ' + f.slice(0, 10) + ' ') &&
        /^-[ ]\*\*Session Key\*\*: \S.+$/m.test(header) && header.split('\n').includes('- **Session ID**: ' + sessionId) && header.includes('\n- **Source**: ') && excerpt?.includes(phrase);
    }) ?? null));
  }`;

export async function resetCheckpoint(agent, sessionArgs, phrase, run = inAgent, pause = ms => new Promise(r => setTimeout(r, ms)), request = api, sessionId) {
  const version = await run(agent, ['openclaw', '--version']);
  const label = /^(?:OpenClaw\s+)?(\d{4}\.[^\s]+)(?:\s|$)/m.exec(version.out)?.[1];
  const eligible = checkpointEligible(label);
  if (version.code !== 0 || eligible === undefined) throw new Error('Could not identify the running stable OpenClaw version for the checkpoint');
  if (!eligible) return { skipped: `OpenClaw ${label} predates the session-memory hook` };
  if (!sessionId) throw new Error('The model turn did not identify its outgoing session');
  const policy = await run(agent, ['openclaw', 'config', 'get', 'hooks.internal', '--json']);
  if (policy.code !== 0) throw new Error('Cannot verify the checkpoint slug policy');
  const hooks = JSON.parse(policy.out);
  if (!hooks || typeof hooks !== 'object' || hooks.entries?.['session-memory']?.llmSlug === true) throw new Error('Cannot reset with model-generated checkpoint slugs');
  const usage = async () => {
    const { status, json } = await request('/v1/agents/' + agent.id + '/usage');
    if (status !== 200 || !Number.isSafeInteger(json.calls) || json.calls <= 0 || !Number.isSafeInteger(json.totalTokens) || json.totalTokens <= 0) throw new Error('Cannot verify model usage for the checkpoint');
    return [json.calls, json.totalTokens].join('/');
  };
  const probe = async (...args) => {
    const r = await run(agent, ['node', '-e', memoryProbe, workspaceOf(agent) + '/memory', ...args]);
    if (r.code !== 0) throw new Error('Could not inspect the workspace memory for the reset checkpoint');
    return JSON.parse(r.out);
  };
  const prior = JSON.stringify(await probe());
  const before = await usage();
  const reset = await run(agent, [...sessionArgs, '--message', '/reset', '--json', '--timeout', '60'], 90_000);
  if (reset.code !== 0) throw new Error('The session reset command failed');
  for (let attempt = 0; attempt < 30; attempt++) {
    if (attempt) await pause(1000);
    const file = await probe(prior, phrase, sessionId);
    if (file) return [[`reset saved this turn in memory/${file}`, true], ['reset added no model usage', await usage() === before]];
  }
  return [['reset saved a new dated excerpt containing this turn', false, 'No matching conversation summary appeared in workspace memory']];
}

export async function main(load = releaseModules) {
  const expected = await fleetSearchProvider(api);
  await requireRoom(1);
  const [{ RELIED_PLUGINS }, registryPlugins] = await load('src/openclaw/configWriter.ts', [
    ['src/openclaw/capabilityProbe.cjs', 'registryPlugins'], ['scripts/core-live-helpers.mjs', 'pluginsById'],
  ]);
  const agent = await createAgent(`${PREFIX} ${Date.now().toString(36)}`);
  log(`agent ${agent.name}`);
  const braveKey = await coreWebScenarios(agent, expected);

  await scenario('C3 its memory search tool finds a note by meaning', async () => {
    const fact = `The household tortoise is called Bartholomew-${nonce} and eats dandelions.`;
    const wrote = await inShell(agent, `printf '\\n- %s\\n' '${fact}' >> ${workspaceOf(agent)}/MEMORY.md`);
    const index = await inAgent(agent, ['openclaw', 'memory', 'index', '--force', '--agent', agent.slug], 300_000);
    // No word in common with the note: only working embeddings find it.
    const out = await gatewayTool(agent, 'memory_search', { query: 'what reptile pet lives here and what does it eat' }, 180_000);
    return [
      ['the note is in its MEMORY.md and indexed', wrote.code === 0 && index.code === 0, `${wrote.out} ${index.out.slice(-300)}`],
      ['the running gateway ran memory_search', out.ok === true && !out.isError, `HTTP ${out.status} ${out.error ?? out.text}`],
      ['it found the note', `${out.text} ${JSON.stringify(out.data ?? '')}`.includes(`Bartholomew-${nonce}`), out.text.slice(0, 300)],
    ];
  });

  await scenario('C4 every plugin its working depends on is on it', async () => {
    const list = await inAgent(agent, ['openclaw', 'plugins', 'list', '--json'], 180_000);
    let listed;
    try { listed = JSON.parse(list.out.slice(list.out.search(/[[{]/))); } catch { /* said below */ }
    const image = spawnSync('docker', ['inspect', String(agent.runtimeRef || '').replace(/^docker:\/\//, ''), '--format',
      '{{ index .Config.Labels "org.hatchabot.channels" }}|{{ index .Config.Labels "org.hatchabot.plugins" }}|{{ index .Config.Labels "org.hatchabot.embed-engine" }}'], { encoding: 'utf8' });
    const [channels = '', plugins = '', engine = ''] = String(image.stdout ?? '').trim().split('|');
    const baked = [...channels.split(','), ...plugins.split(',').map((x) => x.split('=')[0])].filter(Boolean);
    const wrong = listed ? judgePlugins(listed, RELIED_PLUGINS, { braveKey, engine: engine === 'none' ? 'none' : 'baked', baked }, registryPlugins) : ['openclaw plugins list --json gave nothing to read'];
    return [
      ['its image says what it carries', image.status === 0 && baked.length > 0, String(image.stderr ?? '').slice(0, 200) || 'no plugin labels on the image'],
      [`all ${RELIED_PLUGINS.length} are there, and the ones it needs are working`, wrong.length === 0, wrong.join(' · ')],
    ];
  });

  const sessionArgs = ['openclaw', 'agent', '--agent', agent.slug, '--session-id', `core-${nonce}`];
  let outgoingId;
  const phrase = `This is the cedar ledger ${nonce}.`;
  await scenario('C5 one model turn reads and writes a file with its tools', async () => {
    const word = `quince${nonce}`;
    const dir = workspaceOf(agent);
    const put = await inShell(agent, `printf '%s\\n' '${word}' > ${dir}/core-live-note.txt && rm -f ${dir}/core-live-copy.txt`);
    const turn = await inAgent(agent, [...sessionArgs,
      '--message', `${phrase} Read the file ${dir}/core-live-note.txt. It holds one word. Write that same word, and nothing else, to a new file ${dir}/core-live-copy.txt. Then reply with only that word.`,
      '--json', '--timeout', '300'], 360_000);
    const output = JSON.parse(turn.out);
    outgoingId = (output.result ?? output).meta?.agentMeta?.sessionId;
    const copy = await inShell(agent, `cat ${dir}/core-live-copy.txt 2>/dev/null || true`);
    return [
      ['the note is in its workspace', put.code === 0, put.out],
      ['it answered with the word, which only the file holds', turn.code === 0 && turn.out.includes(word), turn.out.slice(-600)],
      ['it wrote the copy', copy.out.includes(word), `the copy: ${copy.out.slice(0, 200) || 'not there'}; reply: ${turn.out.slice(-400)}`],
    ];
  });
  await scenario('C6 reset saves the outgoing conversation to workspace memory', () =>
    resetCheckpoint(agent, sessionArgs, phrase, inAgent, undefined, api, outgoingId));
}

export async function run(load = releaseModules) {
  try { await main(load); }
  finally { if (!keep) await cleanupAgents(); }
  return summary();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { if (!await run()) process.exitCode = 1; }
  catch (err) { log(`✗ ${err.message || err}`); process.exitCode = 1; }
}
