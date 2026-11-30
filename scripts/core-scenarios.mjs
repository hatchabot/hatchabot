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
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { RELIED_PLUGINS } from '../src/openclaw/configWriter.ts';
import { cleanupAgents, createAgent, gatewayTool, inAgent, log, requireRoom, scenario, summary, workspaceOf } from './live-lib.mjs';
import { expectedSearchProvider, judgePlugins, judgeSearch } from './core-live-helpers.mjs';

const PREFIX = 'core-live';
const keep = process.argv.includes('--keep');
const nonce = randomBytes(4).toString('hex');
const inShell = (agent, script, ms = 60_000) => inAgent(agent, ['sh', '-c', script], ms);
const PAGE = 'https://example.com/';

async function main() {
  await requireRoom(1);
  const agent = await createAgent(`${PREFIX} ${Date.now().toString(36)}`);
  log(`agent ${agent.name}`);
  // Yes or no, never the key: whether it was built with one decides which provider must answer.
  const braveKey = (await inShell(agent, '[ -n "${BRAVE_API_KEY:-}" ] && echo yes || echo no')).out.trim().endsWith('yes');
  const named = (await inAgent(agent, ['node', '-e', 'try{const c=JSON.parse(require("fs").readFileSync("/home/node/.openclaw/openclaw.json","utf8"));const p=c.tools&&c.tools.web&&c.tools.web.search&&c.tools.web.search.provider;if(typeof p==="string"&&/^[a-z0-9_-]{1,32}$/.test(p))process.stdout.write(p)}catch{}'], 60_000)).out.trim();
  const expected = expectedSearchProvider({ named, hasKey: braveKey });
  log(`built ${braveKey ? 'with' : 'without'} a Brave key${named ? `; its config names ${named}` : ''}: its search should be ${expected}'s`);

  await scenario(`C1 its web search is answered by ${expected}`, async () => {
    const out = await gatewayTool(agent, 'web_search', { query: 'weather forecast', count: 3 });
    const j = judgeSearch(out, expected);
    if (j.verdict === 'warn') log(`   ⚠ ${j.detail} (DuckDuckGo turns machines away at times; nothing of the agent's)`);
    return [[`the running gateway's web_search is answered by ${expected}, with results`, j.verdict === 'pass', j.detail]];
  });

  await scenario('C2 it reads a public web page', async () => {
    const out = await gatewayTool(agent, 'web_fetch', { url: PAGE });
    return [
      ['the running gateway ran web_fetch', out.ok === true && !out.isError, `HTTP ${out.status} ${out.error ?? out.text}`],
      ['the page it read is that page', /Example Domain/i.test(`${out.text} ${JSON.stringify(out.data ?? '')}`), out.text.slice(0, 300)],
    ];
  });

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
    const wrong = listed ? judgePlugins(listed, RELIED_PLUGINS, { braveKey, engine: engine === 'none' ? 'none' : 'baked', baked }) : ['openclaw plugins list --json gave nothing to read'];
    return [
      ['its image says what it carries', image.status === 0 && baked.length > 0, String(image.stderr ?? '').slice(0, 200) || 'no plugin labels on the image'],
      [`all ${RELIED_PLUGINS.length} are there, and the ones it needs are working`, wrong.length === 0, wrong.join(' · ')],
    ];
  });

  await scenario('C5 one model turn reads and writes a file with its tools', async () => {
    const word = `quince${nonce}`;
    const dir = workspaceOf(agent);
    const put = await inShell(agent, `printf '%s\\n' '${word}' > ${dir}/core-live-note.txt && rm -f ${dir}/core-live-copy.txt`);
    const turn = await inAgent(agent, ['openclaw', 'agent', '--agent', agent.slug, '--session-id', `core-${nonce}`,
      '--message', `Read the file ${dir}/core-live-note.txt. It holds one word. Write that same word, and nothing else, to a new file ${dir}/core-live-copy.txt. Then reply with only that word.`,
      '--json', '--timeout', '300'], 360_000);
    const copy = await inShell(agent, `cat ${dir}/core-live-copy.txt 2>/dev/null || true`);
    return [
      ['the note is in its workspace', put.code === 0, put.out],
      ['it answered with the word, which only the file holds', turn.out.includes(word), turn.out.slice(-600)],
      ['it wrote the copy', copy.out.includes(word), `the copy: ${copy.out.slice(0, 200) || 'not there'}; reply: ${turn.out.slice(-400)}`],
    ];
  });
}

main()
  .catch((err) => log(`✗ ${err.message || err}`))
  .finally(async () => {
    if (!keep) await cleanupAgents(PREFIX);
    process.exitCode = summary() ? 0 : 1;
  });
