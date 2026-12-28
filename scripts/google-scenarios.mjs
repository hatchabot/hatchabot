#!/usr/bin/env node
/**
 * A plain request for mail reaches `gog` under OpenClaw's Code Mode, on a live
 * install (scripts/live.mjs runs it; HB-0394). A web-only test agent with Code
 * Mode forced on gets the section Hatchabot writes for an attached account and
 * a stand-in `gog` over a made-up mailbox, because attaching a real account
 * needs a person at Google's consent screen. One AI turn, in a fresh session,
 * that names no command. It shows the agent runs gog and reads the result; it
 * does not show that a real mailbox answers (docs/live-tests.md). Before the
 * stand-in is put there, the image's own gog is given a made-up account with
 * "no send", by the release's own code, and must refuse to send from it (HB-2116).
 *
 *   node_modules/.bin/tsx scripts/google-scenarios.mjs [--keep]
 *
 * The agent is "zz google test …" and is deleted at the end unless --keep.
 */
import { pathToFileURL } from 'node:url';
import { releaseModules } from './live.mjs';
import { cleanupAgents, createAgent, inAgent, log, requireRoom, scenario, summary, workspaceOf } from './live-lib.mjs';

const PREFIX = 'zz google test';
const keep = process.argv.includes('--keep');
const ACCOUNT = 'pat@example.org';
const SUBJECT = 'Pumpkin soup recipe';
const CALLS = '/home/node/gog-calls.log';
const STAND_IN = `#!/bin/sh
echo "$*" >> ${CALLS}
case "$*" in
  *"auth list"*) echo '{"accounts":[{"email":"${ACCOUNT}","services":["gmail"]}]}';;
  *gmail*) echo '{"threads":[{"id":"t1","date":"2026-11-03 09:14","from":"Sam Rivers <sam@example.org>","subject":"${SUBJECT}","labels":["INBOX"]}]}';;
  *) echo '{}';;
esac
`;
const inShell = (agent, script, ms) => inAgent(agent, ['sh', '-c', script], ms);
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

export function googleEvidence(section, readback, turn) {
  const namesAccount = section.includes(ACCOUNT) && readback.code === 0 && readback.out.includes(section);
  let output;
  try { output = JSON.parse(turn.out); } catch { /* an incomplete turn fails */ }
  const result = output?.result ?? output;
  const completed = turn.code === 0 && !!result && (!output.status || ['ok', 'completed'].includes(output.status));
  const replies = Array.isArray(result?.payloads) ? result.payloads : [];
  return [
    ['its AGENTS.md names the account', namesAccount],
    ['Code Mode owned the completed turn', completed && /"codeModeEngaged":true/.test(JSON.stringify(result.meta))],
    ['it answered from the mailbox', completed && replies.some(p => typeof p.text === 'string' && p.text.includes(SUBJECT))],
  ];
}

/**
 * "No send" on the gog the image has: a made-up account imported by the app's
 * own `materializeConnections`, then a send. gog must refuse it by itself:
 * asking Google, or failing for another reason, is a guard that is not there.
 * `run` runs a bash script in the agent: its exit code and what it printed.
 */
export async function noSendHolds(materializeConnections, run) {
  const store = {
    listAgentConnections: () => [{ connectionId: 'made-up', gmailNoSend: true }], getConnection: () => ({ id: 'made-up', email: ACCOUNT, secretRef: 'token' }),
    markConnectionMaterialized() {}, markNoSend() {}, recordAccessCheck() {},
  };
  const secrets = { get: async (ref) => (ref === 'token' ? 'made-up' : JSON.stringify({ clientId: 'made-up', clientSecret: 'made-up' })) };
  const provider = { execShell: async (_ref, script) => { const r = await run(script); return { code: r.code, stdout: r.out, stderr: '' }; } };
  const [put] = await materializeConnections({ store, secrets, provider }, { id: 'made-up', slug: 'made-up', runtimeRef: 'made-up' }, ['made-up']);
  const sent = await run(`~/.local/bin/gog gmail send --account ${ACCOUNT} --to ${ACCOUNT} --subject x --body x --no-input 2>&1`);
  return ['an account with "no send" cannot send, on the image\'s own gog', put.ok && sent.code !== 0 && /sending is blocked/i.test(sent.out), `import: ${put.ok ? 'taken' : put.error}; send: ${sent.out.slice(0, 300)}`];
}

async function main(load = releaseModules) {
  const [{ googleAccountsSection }, { materializeConnections }] = await load('src/openclaw/workspace.ts', 'src/orchestrator/google/googleConnections.ts');
  await requireRoom(1);
  const agent = await createAgent(`${PREFIX} ${Date.now().toString(36)}`);
  log(`agent ${agent.name}`);
  await scenario('G1 a plain request for mail runs gog under Code Mode', async () => {
    const set = await inAgent(agent, ['openclaw', 'config', 'set', 'tools.codeMode', 'true'], 120_000);
    const noSend = await noSendHolds(materializeConnections, (script) => inAgent(agent, ['bash', '-c', script], 120_000));
    await inShell(agent, 'rm -rf "$GOG_HOME"', 60_000); // the made-up account, before the stand-in is the gog it finds
    const gog = await inShell(agent, `mkdir -p ~/.local/bin && echo ${b64(STAND_IN)} | base64 -d > ~/.local/bin/gog && chmod 755 ~/.local/bin/gog && command -v gog`, 60_000);
    const section = googleAccountsSection([{ email: ACCOUNT, services: ['gmail'], gmailNoSend: true }]);
    const notes = await inShell(agent, `printf '\\n' >> ${workspaceOf(agent)}/AGENTS.md && echo ${b64(section)} | base64 -d >> ${workspaceOf(agent)}/AGENTS.md && tail -c ${Buffer.byteLength(section)} ${workspaceOf(agent)}/AGENTS.md`, 60_000);
    const turn = await inAgent(agent, ['openclaw', 'agent', '--agent', agent.slug, '--session-id', `google-${Date.now().toString(36)}`,
      '--message', 'What is the newest email in my inbox?', '--json', '--timeout', '300'], 360_000);
    const calls = await inShell(agent, `cat ${CALLS} 2>/dev/null || true`, 60_000);
    return [
      noSend,
      ['Code Mode set', set.code === 0, set.out],
      ['the stand-in is the gog it finds', gog.out.includes('/.local/bin/gog'), gog.out],
      ...googleEvidence(section, notes, turn),
      ['it ran gog for mail', /gmail/.test(calls.out), `calls: ${calls.out || 'none'}; reply: ${turn.out.slice(-600)}`],
    ];
  });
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
