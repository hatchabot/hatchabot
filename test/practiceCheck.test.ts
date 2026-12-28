import { copyCoreLiveHelpers, copyRuntimePins } from './helpers/runtimePinsFixture.js';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { PRACTICE_OPENCLAW } from '../src/orchestrator/skills/skillTrials.js';
import { fixtureBin, readerHome, sandboxedScript, scriptEnv, shellWord, systemTool } from './helpers/scriptEnv.js';
import { bounded } from './helpers/scriptRun.js';

/**
 * The candidate gate's practice turn (HB-1418) with no Docker and no OpenClaw:
 * `docker` here runs what it is asked in a sandbox standing in for the agent's
 * container (its /home/node/.openclaw a temp folder, its PATH only shims), and
 * `openclaw` is a stand-in that answers each of the gate's steps and whose
 * practice run keeps its transcript where the test says. Nothing reaches the
 * real machine, a model or the network. It does not prove where a real
 * OpenClaw keeps one: the gate, run on a real candidate, does.
 */
const ROOT = resolve(__dirname, '..');
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx');
const SLUG = 'gate-agent';
const CONTAINER = `hatchabot-${SLUG}-fixture-`;
const P = PRACTICE_OPENCLAW;
/** The practice run's two calls, as the stand-in keeps them: each one's event id and usage. */
const RUN = [['e1', { input: 100, output: 40, cacheRead: 2000, cacheWrite: 300 }], ['e2', { input: 50, output: 10, cacheRead: 2100, cacheWrite: 0 }]] as const;
const TOOLS = ['bash', 'sh', 'date', 'od', 'tr', 'sed', 'sort', 'grep', 'tail', 'head', 'seq', 'sleep', 'cat', 'dirname', 'mkdir', 'mktemp', 'paste', 'rm'];
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
// tsx opens a Unix socket here. Its path length is bounded even on deep checkouts.
const shared = mkdtempSync('/tmp/hb-practice-tsx-');
afterAll(() => rmSync(shared, { recursive: true, force: true }));
/** A check's bound (`bounded`): inside a test's thirty seconds, so one that hangs fails there, named. */
const CHECK_MS = 25_000;
/**
 * The gate's: its twenty steps, each a few process starts, the practice check among them with the
 * gate's own settle of 8 s, which the first gate test is there to see. Its tests have 150 s.
 */
const GATE_MS = 120_000;

/**
 * Where the stand-in's practice run keeps its two calls: its state folder, the
 * agent's own transcripts, or both; in both but only its last call ('part'), or
 * that under another id ('part-new-id'); or with no event ids at all, in its
 * state folder alone ('no-ids') or in both ('no-ids-both').
 */
type Keeps = 'state' | 'both' | 'own' | 'part' | 'part-new-id' | 'no-ids' | 'no-ids-both';
/**
 * `ends`: how the run ends, answered (ok) or cut off at its limit (timeout). `seen`: whether the agent's own transcripts hold a call from before ('before'), and
 * whether the gate's ask adds one where the usage reader reads ('ask'), or neither ('none'). `repeats`:
 * the call from before has the id of the run's first. `many`: 100000 more calls from before, more than
 * the usage reader lists by id. `date`: the container's `date` knows no %N, and prints seconds alone.
 */
function sandbox({ keeps = 'state', runs = '2026.10.1', label = runs, engine = 'none', harness = false, heartbeat = '"0m"', ends = 'ok', seen = 'ask', later, repeats = false, many = false, date }: { keeps?: Keeps; runs?: string; label?: string; engine?: string; harness?: boolean; heartbeat?: string; ends?: 'ok' | 'timeout'; seen?: 'ask' | 'before' | 'none'; later?: 'copy' | 'other' | 'drop' | 'rename'; repeats?: boolean; many?: boolean; date?: 'seconds' } = {}) {
  const root = readerHome('hb-practice-check-'); dirs.push(root);
  // The fixture's Node shims use require even when TMPDIR is inside this ESM checkout.
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}\n');
  const bin = fixtureBin(root, dirs), home = join(root, 'home'), state = join(home, '.openclaw'), inside = join(root, 'container-tmp');
  // The gate passes this absolute container path across both JS and shell source.
  // Give it a private mount point with the same simple spelling in both languages.
  const mount = mkdtempSync(join(shared, 'mount-')); dirs.push(mount);
  const mountedState = join(mount, '.openclaw');
  symlinkSync(state, mountedState);
  const agentDir = join(state, 'agents', SLUG, 'agent');
  for (const d of [home, inside, agentDir, join(state, 'agents', SLUG, 'sessions'), join(state, 'devices'), join(state, 'credentials')]) mkdirSync(d, { recursive: true });
  symlinkSync(process.execPath, join(bin, 'node'));
  for (const tool of TOOLS) symlinkSync(systemTool(tool), join(bin, tool));
  // The agent's config, the files the gate looks for, and its own transcripts, with one call from before.
  writeFileSync(join(state, 'openclaw.json'), JSON.stringify({ tools: { web: { search: { provider: 'duckduckgo' } } }, agents: { defaults: { model: { primary: 'anthropic/fixture' }, models: harness ? { 'anthropic/fixture': { agentRuntime: { id: 'claude-cli' } } } : {} }, entries: { [SLUG]: {} } } }));
  writeFileSync(join(state, 'agents', SLUG, 'sessions', 'sessions.json'), JSON.stringify({ [`agent:${SLUG}:main`]: { updatedAt: 1 } }));
  writeFileSync(join(state, 'devices', 'pending.json'), '{}');
  writeFileSync(join(state, 'credentials', 'telegram-pairing.json'), '{}');
  const own = new Database(join(agentDir, 'openclaw-agent.sqlite'));
  own.exec('CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT, event_zstd BLOB)');
  if (seen !== 'none') own.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, NULL)').run('main', 1, Date.now() - 60_000,
    JSON.stringify({ type: 'message', id: repeats ? 'e1' : 'm1', timestamp: new Date().toISOString(), message: { role: 'assistant', model: 'claude-opus-4-8', usage: { input: 5000, output: 0, cacheRead: 0, cacheWrite: 0 } } }));
  if (many) {
    const put = own.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, NULL)'), at = new Date(Date.now() - 120_000).toISOString();
    own.transaction(() => { for (let i = 0; i < 100_000; i++) put.run('old', i + 1, Date.now() - 120_000, `{"type":"message","id":"h${i}","timestamp":"${at}","message":{"role":"assistant","model":"claude-opus-4-8","usage":{"input":1,"output":0,"cacheRead":0,"cacheWrite":0}}}`); })();
  }
  own.close();
  // The gate's ask, answered: its call in the agent's own transcripts, as a real turn leaves one. Dated no
  // earlier than what the gate was told the time is (askedAt): on a machine whose clock is set back between
  // the two, the call read as one from before the ask. What stops it is kept (askTrouble) and fails the
  // test by name: it was thrown away, and all that was left of a red public CI was a turn nobody saw (HB-2235).
  const askLands = join(root, 'ask-lands.js'), askedAt = join(root, 'asked-at'), askTrouble = join(root, 'ask-trouble.log');
  writeFileSync(askLands, `const fs=require('node:fs'),at=Math.max(Date.now(),Number(fs.readFileSync(${JSON.stringify(askedAt)},'utf8')));
const db=new (require('node:sqlite').DatabaseSync)(${JSON.stringify(join(agentDir, 'openclaw-agent.sqlite'))});db.exec('PRAGMA busy_timeout=5000');
db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, NULL)').run('main',2,at,JSON.stringify({type:'message',id:'a1',timestamp:new Date(at).toISOString(),message:{role:'assistant',model:'claude-opus-4-8',usage:{input:300,output:5,cacheRead:0,cacheWrite:0}}}));db.close();`);
  // later: what a release does in the agent's own store a moment after the run ends, after the read just
  // after it and before the read once the run has settled (the third): a copy of the run (its ids, or
  // other ones), the agent's call from before taken out ('drop'), or that call given another id ('rename').
  // Made then, by the docker stand-in, not by a writer left running on a timer that a loaded machine
  // could make land before the first of those reads or after the second (HB-1631).
  const laterJs = join(root, 'later.js');
  writeFileSync(laterJs, `const [file,rows]=process.argv.slice(2);const db=new (require('node:sqlite').DatabaseSync)(file);
if(rows==='drop')db.exec("DELETE FROM transcript_events WHERE session_id='main' AND seq=1");
else if(rows==='rename')db.exec("UPDATE transcript_events SET event_json=replace(event_json,'\\"id\\":\\"m1\\"','\\"id\\":\\"m1-moved\\"') WHERE session_id='main' AND seq=1");
else{const put=db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, NULL)');
JSON.parse(rows).forEach(([id,u],i)=>put.run('p1-later',i+1,Date.now(),JSON.stringify({type:'message',id,timestamp:new Date().toISOString(),message:{role:'assistant',model:'claude-opus-4-8',usage:u}})));}
db.close();`);
  const laterRows = later === 'drop' || later === 'rename' ? later : JSON.stringify(later === 'copy' ? RUN : [['e9-later', RUN[1][1]]]);
  const log = join(root, 'docker.log'), timing = join(root, 'timing.log');
  // docker: `exec` runs in the stand-in container; the gate's image questions get the candidate's answers.
  writeFileSync(join(bin, 'docker'), `#!/usr/bin/env node
const fs=require('node:fs'),cp=require('node:child_process');
const a=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a.map(x=>x.length>60?x.slice(0,60)+'…':x))+'\\n');
const sub=s=>s.replaceAll('/home/node/.openclaw',${JSON.stringify(mountedState)});
if(a[0]==='exec'){
  let i=1;const stdin=a[i]==='-i';if(stdin)i++;
  if(a[i]!==${JSON.stringify(CONTAINER)}){process.stderr.write('Error: No such container: '+a[i]+'\\n');process.exit(1);}
  if(a[i+1]==='date'&&${JSON.stringify(date === 'seconds')}){process.stdout.write(Math.floor(Date.now()/1000)+'\\n');process.exit(0);}
  // The tool call on the agent's running gateway (scripts/gateway-tool.cjs on stdin): the gateway's answer, never a real port of this machine.
  if(a[i+1]==='node'&&a[i+2]==='-'){fs.readFileSync(0);process.stdout.write(JSON.stringify({status:200,ok:true,text:'',data:{provider:'duckduckgo',count:3}})+'\\n');process.exit(0);}
  // A login shell would read the machine's profile: plain bash here.
  const cmd=a.slice(i+1).map(sub).map(x=>x==='-lc'?'-c':x);
  const reader=cmd[0]==='node'&&cmd[1]==='-e',input=stdin?fs.readFileSync(0,'utf8'):'';
  if(reader&&${JSON.stringify(Boolean(later))}&&fs.existsSync(${JSON.stringify(timing)})&&fs.readFileSync(${JSON.stringify(timing)},'utf8').split('\\n').filter(l=>l.includes('readEnded')).length===2)
    cp.execFileSync(process.execPath,[${JSON.stringify(laterJs)},${JSON.stringify(join(agentDir, 'openclaw-agent.sqlite'))},${JSON.stringify(laterRows)}]);
  // When each usage read ended, and the deadline the practice was given.
  const payload=/'([A-Za-z0-9+\\/=]+)'\\s*\\}\\s*<\\/dev\\/null\\s*$/.exec(input);
  if(payload)fs.appendFileSync(${JSON.stringify(timing)},JSON.stringify({practiceExpiresAt:JSON.parse(Buffer.from(payload[1],'base64').toString()).expiresAt})+'\\n');
  const r=cp.spawnSync(cmd[0],cmd.slice(1),{cwd:${JSON.stringify(home)},input:sub(input),env:{HOME:${JSON.stringify(home)},PATH:${JSON.stringify(bin)},TMPDIR:${JSON.stringify(inside)}},encoding:'utf8',maxBuffer:16*1024*1024});
  if(reader)fs.appendFileSync(${JSON.stringify(timing)},JSON.stringify({readEnded:Date.now()})+'\\n');
  if(a[i+1]==='date')fs.writeFileSync(${JSON.stringify(askedAt)},r.stdout||'0');
  // Written whole before the exit: a write to a pipe left pending is cut off by it (a usage read is near 1 MB with many calls).
  fs.writeSync(1,r.stdout||'');fs.writeSync(2,r.stderr||'');process.exit(r.status??1);
}
if(a[0]==='image'&&a[1]==='inspect'){process.stdout.write(a.join(' ').includes('openclaw-version')?(${JSON.stringify(label)}):a.join(' ').includes('embed-engine')?(${JSON.stringify(engine)}):'');process.exit(0);}
if(a[0]==='ps'){process.stdout.write(${JSON.stringify(CONTAINER)}+'\\n');process.exit(0);}
if(a[0]==='inspect'){process.stdout.write('hatchabot-runtime:'+${JSON.stringify(runs)}+'\\n');process.exit(0);}
process.exit(1);
`, { mode: 0o755 });
  // openclaw: each gate step's answer, and a practice run that keeps its calls where the test says.
  writeFileSync(join(bin, 'openclaw'), `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const argv=process.argv.slice(2),say=(x)=>{process.stdout.write(typeof x==='string'?x:JSON.stringify(x));process.exit(0);};
const own=${JSON.stringify(agentDir)};
if(argv[0]==='--version')say('OpenClaw '+${JSON.stringify(runs)}+'\\n');
if(argv[0]==='config'&&argv[1]==='get')say({'memory.search.provider':'"openai-compatible"','agents.defaults.heartbeat.every':${JSON.stringify(heartbeat)}}[argv[2]]||'');
if(argv[0]==='memory'&&argv[1]==='status')say('Embeddings: ready\\nSemantic vectors: ready\\n');
if(argv[0]==='memory'&&argv[1]==='search')say({results:[{snippet:fs.readFileSync(path.join(own,'MEMORY.md'),'utf8')}]});
if(argv[0]==='doctor'){
  const args=argv[1]==='--lint'?['doctor','--lint','--severity-min','error','--json']:['doctor','--post-upgrade','--json'];
  require('node:assert/strict').deepEqual(argv,args);
  const file=path.join(own,argv[1]);
  if(!fs.existsSync(file))say({findings:[]});
  const {body,status}=JSON.parse(fs.readFileSync(file,'utf8'));
  fs.writeSync(1,body);process.exit(status);
}
if(argv[0]==='sessions')say({sessions:[{key:'agent:${SLUG}:main',updatedAt:1}]});
if(argv[0]==='cron')say({jobs:[]});
if(argv[0]==='models')say([{key:'anthropic/fixture-model'}]);
if(argv[0]==='devices')say({pending:[],paired:[]});
if(argv[0]==='plugins')say({plugins:[{id:'duckduckgo',enabled:true,status:'loaded'},...['memory-core','active-memory'].map(id=>({id,origin:'bundled',enabled:true,status:'loaded'})),...['telegram','anthropic','ollama','browser','talk-voice','code-mode-quickjs'].map(id=>({id,origin:'bundled',enabled:false,status:'disabled'}))]});
if(argv[0]!=='agent'||argv[1]!=='exec')say('{}');
const sq=require('node:sqlite');
const config=JSON.parse(fs.readFileSync(argv[argv.indexOf('--config')+1],'utf8'));
const workspace=argv[argv.indexOf('--cwd')+1];
const keeps=${JSON.stringify(keeps)},noIds=keeps.startsWith('no-ids');
const call=(id,usage)=>JSON.stringify({type:'message',...(noIds?{}:{id}),timestamp:new Date().toISOString(),message:{role:'assistant',model:'claude-opus-4-8',usage}});
const RUN=${JSON.stringify(RUN)};
const keep=(file,which)=>{
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const db=new sq.DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS transcript_events (session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT, event_zstd BLOB)');
  const put=db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, NULL)');
  which.forEach(([id,u],i)=>put.run('p1',i+1,Date.now(),call(id,u)));
  db.close();
};
if(keeps!=='own')keep(path.join(argv[argv.indexOf('--state-dir')+1],'agents',${JSON.stringify(SLUG)},'agent','openclaw-agent.sqlite'),RUN);
const ownCopy={own:RUN,both:RUN,'no-ids-both':RUN,part:[RUN[1]],'part-new-id':[['e2-copy',RUN[1][1]]]}[keeps];
if(ownCopy)keep(path.join(config.agents.entries[${JSON.stringify(SLUG)}].agentDir,'openclaw-agent.sqlite'),ownCopy);
if(${JSON.stringify(ends)}==='timeout'){process.stdout.write(JSON.stringify({ok:false,status:'timeout',usage:{input:150,output:50,total:200}}));process.exit(2);}
const skill=/\\[skill-check:[a-f0-9]+\\]/.exec(fs.readFileSync(path.join(workspace,'skills','hatchabot-writing','SKILL.md'),'utf8'))[0];
const sample=/\\[sample-check:[a-f0-9]+\\]/.exec(fs.readFileSync(path.join(workspace,'sample.md'),'utf8'))[0];
say({ok:true,status:'ok',final:'The seed library opens Saturday at 10. '+skill+' '+sample,toolSummary:{calls:2},usage:{input:100,output:40,total:140}});
`, { mode: 0o755 });
  // curl, for the gate's console step: the console answers.
  writeFileSync(join(bin, 'curl'), '#!/bin/bash\nprintf 200\n', { mode: 0o755 });
  // hatchabot: the gate's CLI, for one agent that is made, answers and goes.
  const cli = join(bin, 'gate cli');
  writeFileSync(cli, `#!/bin/bash
echo "$*" >> ${shellWord(join(root, 'hatchabot.log'))}
case "$1" in
  embedder) echo 'embedding: an external server is used — http://search.example.invalid' ;;
  create) echo 'created-id fixture-id'; printf '%s' "$2" > ${shellWord(join(root, 'name'))}; printf '"%s" is RUNNING.\\n' "$2" ;;
  list) printf '[{"name":"%s","id":"fixture-id","slug":"${SLUG}","state":"RUNNING","busy":false}]\\n' "$(cat ${shellWord(join(root, 'name'))})" ;;
  image) echo "$2 already runs that image" ;;
  ask) ${seen === 'ask' ? `node --no-warnings ${shellWord(askLands)} 2>> ${shellWord(askTrouble)} || echo "ask-lands.js: exit $?" >> ${shellWord(askTrouble)}; ` : ''}printf '%s\\n' "$3" | grep -o 'PING-[0-9a-f]*' ;;
  console) exit 0 ;;
  delete) [ ! -f ${shellWord(join(root, 'refuse-delete'))} ] ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const env = scriptEnv(home, bin, { TMPDIR: shared, HATCHABOT_CLI: cli });
  const check = (release = runs, more: string[] = []) => {
    // A short settle, so each check is quick, unless the test names one; the gate's own is 8 s.
    const settle = more.includes('--settle-ms') ? [] : ['--settle-ms', '100'];
    const r = bounded('practice-check.ts', CHECK_MS, spawnSync(TSX, ['scripts/practice-check.ts', CONTAINER, SLUG, release, ...more, ...settle], { cwd: ROOT, env, encoding: 'utf8', timeout: CHECK_MS }));
    return { code: r.status, last: r.stdout.trim().split('\n').pop() ?? '', stderr: r.stderr };
  };
  // The gate always runs from a copy of its own, with no .env and no database: run from the checkout,
  // it read the checkout's real .env and the record of the database that names (HB-1734, S14 review 1
  // #1). With tsx, the checkout's src, node_modules and package settings are linked in, for its
  // practice check. noTsx: a copy with no node_modules, its release rules beside it; crashes: that
  // copy's tsx stops at once, as a check that throws does.
  const gate = (o: { noTsx?: boolean; crashes?: boolean; braveFleet?: boolean } = {}) => {
    const from = join(root, 'repo');
    mkdirSync(join(from, 'scripts'), { recursive: true });
    for (const f of ['candidate-gate.sh', 'gateway-tool.cjs']) copyFileSync(join(ROOT, 'scripts', f), join(from, 'scripts', f));
    copyRuntimePins(from, !o.noTsx && !o.crashes);
    copyCoreLiveHelpers(from, !o.noTsx && !o.crashes);
    if (o.braveFleet) writeFileSync(join(from, 'scripts/fleet.json'), JSON.stringify({ active: 'brave', keySet: true }));
    if (!o.noTsx && !o.crashes) {
      for (const f of ['practice-check.ts', 'relied-plugins.ts']) copyFileSync(join(ROOT, 'scripts', f), join(from, 'scripts', f));
      for (const f of ['src', 'node_modules', 'package.json', 'tsconfig.json']) symlinkSync(join(ROOT, f), join(from, f));
    } else {
      if (o.crashes) {
        // As Node ends on a throw: exit 1, as a verdict that does not hold, its version the last line (HB-1453).
        mkdirSync(join(from, 'node_modules', '.bin'), { recursive: true });
        writeFileSync(join(from, 'node_modules', '.bin', 'tsx'), '#!/bin/bash\ncat >&2 <<\'EOF\'\n/w/scripts/practice-check.ts:1\nconst made = up();\n             ^\n\nTypeError: a made-up crash\n    at made-up frame (practice-check.ts:1:1)\n\nNode.js v22.0.0\nEOF\nexit 1\n', { mode: 0o755 });
      }
    }
    const r = bounded('candidate-gate.sh', GATE_MS, spawnSync('bash', [sandboxedScript(join(from, 'scripts', 'candidate-gate.sh')), `hatchabot-runtime:${runs}`], { cwd: root, env, encoding: 'utf8', timeout: GATE_MS }));
    const trouble = existsSync(askTrouble) ? readFileSync(askTrouble, 'utf8').trim() : '';
    if (trouble) throw new Error(`the stand-in for the agent's answer could not leave its call: ${trouble}`);
    return { code: r.status, out: r.stdout + r.stderr, from };
  };
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  const timings = () => readFileSync(timing, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { readEnded?: number; practiceExpiresAt?: number });
  return { check, gate, calls, timings, root, inside, agentDir };
}

const STEP = 'one practice turn: its transcript is where Practice reads it, and it is counted once';
const held = (settled = '0.1 s') => `the run's 2 calls (4600 tokens) are in its own state folder, where Practice reads them, and none of them is in the agent's own usage (by their ids), which did not rise, then or in the ${settled} after the run ended: counted once`;
const HELD = held();
const move = (settled?: string) => `Practice may move to OpenClaw 2026.10.1: ${held(settled)}. A Hatchabot release may now move PRACTICE_OPENCLAW (src/openclaw/releaseLabel.mjs) from ${P} to 2026.10.1`;
const MOVE = move();
const TWICE = 'the agent\'s own transcripts hold 2 of the run\'s 2 calls too (by their ids), where the usage sampler counts them again: counted twice';

describe('the candidate gate checks that Practice may run on its OpenClaw (HB-1418)', () => {
  it('holds when the run keeps its transcript in its own state folder and the agent\'s usage does not rise by it, and says the pin may move to that release', () => {
    const s = sandbox();
    const r = s.check();
    expect(r.code, r.stderr).toBe(0);
    expect(r.last).toBe(MOVE);
    // The practice went over stdin, as Practice sends it, and its folder is gone.
    expect(s.calls()).toContainEqual(['exec', '-i', CONTAINER, 'bash', '-s']);
    expect(readdirSync(s.inside).filter((f) => f.startsWith('hb-skill-practice-'))).toEqual([]);
  });

  it('says so on the release Practice already runs on, and says a wrong count there is Practice\'s to fix', () => {
    const r = sandbox({ runs: P }).check();
    expect(r.code, r.stderr).toBe(0);
    expect(r.last).toBe(`Practice holds on OpenClaw ${P}, the release it runs on: ${HELD}`);
    const wrong = sandbox({ runs: P, keeps: 'both' }).check();
    expect(wrong.code).toBe(1);
    expect(wrong.last).toBe(`Practice runs on OpenClaw ${P} and counts it wrong there: ${TWICE}. That is Practice's to fix (src/orchestrator/skills/skillTrials.ts), not this image's`);
  });

  it('does not hold when the run is in the agent\'s own transcripts too, where the usage sampler would count it again', () => {
    const r = sandbox({ keeps: 'both' }).check();
    expect(r.code).toBe(1);
    expect(r.last).toBe(`Practice stays on OpenClaw ${P}: ${TWICE}`);
  });

  // Review (M1): a run whose last call alone was copied into the agent's own store passed as
  // "rose by 2160: counted once", the rise being under the run's 4600.
  it('does not hold when any one of the run\'s calls is in the agent\'s own transcripts too, found by its id', () => {
    const r = sandbox({ keeps: 'part' }).check();
    expect(r.code).toBe(1);
    expect(r.last).toBe(`Practice stays on OpenClaw ${P}: the agent's own transcripts hold 1 of the run's 2 calls too (by their ids), where the usage sampler counts them again: counted twice`);
  });

  it('could not check when the agent\'s own usage rose by calls the ids do not find, and says so', () => {
    const r = sandbox({ keeps: 'part-new-id' }).check();
    expect(r.code).toBe(3);
    expect(r.last).toBe(`Practice stays on OpenClaw ${P}: could not check: the agent's own usage rose by 2160 tokens in 1 call while the practice ran, none of them the run's by their ids: another turn ran meanwhile, or this release keeps a copy of the run under other ids. Run the gate again`);
  });

  it('with calls that carry no ids, holds only by the totals with the heartbeat off, and says which it went by', () => {
    const quiet = sandbox({ keeps: 'no-ids' }).check();
    expect(quiet.code, quiet.stderr).toBe(0);
    expect(quiet.last).toBe(`Practice may move to OpenClaw 2026.10.1: the run's 2 calls (4600 tokens) are in its own state folder, where Practice reads them, and the agent's own usage did not rise, then or in the 0.1 s after the run ended (by its totals: the run's calls carry no ids; the agent's heartbeat is off): counted once. A Hatchabot release may now move PRACTICE_OPENCLAW (src/openclaw/releaseLabel.mjs) from ${P} to 2026.10.1`);
    const beating = sandbox({ keeps: 'no-ids', heartbeat: '"30m"' }).check();
    expect(beating).toMatchObject({ code: 3, last: `Practice stays on OpenClaw ${P}: could not check: the run's calls carry no ids, and the agent's heartbeat is not off, so another turn could have hidden a copy of the run. Run the gate again` });
    const copied = sandbox({ keeps: 'no-ids-both' }).check();
    expect(copied).toMatchObject({ code: 3, last: `Practice stays on OpenClaw ${P}: could not check: the agent's own usage rose by 4600 tokens in 2 calls while the practice ran, and the run's calls carry no ids to tell them apart. Run the gate again` });
  });

  // Review (N1): a copy written into the agent's own store a moment after the run ended passed as "may move".
  it('does not hold, or could not check, when the agent\'s own usage changes in the moment after the run ends', () => {
    const copy = sandbox({ later: 'copy' }).check();
    expect(copy).toMatchObject({ code: 1, last: `Practice stays on OpenClaw ${P}: the agent's own transcripts hold 2 of the run's 2 calls too (by their ids), copied there within 0.1 s of the run's end, where the usage sampler counts them again: counted twice` });
    const other = sandbox({ later: 'other' }).check();
    expect(other).toMatchObject({ code: 3, last: `Practice stays on OpenClaw ${P}: could not check: the agent's own usage changed after the run ended (by 2160 tokens in 1 call within 0.1 s): this release may keep a copy of the run there a moment later, or another turn ran. Run the gate again` });
  });

  // HB-1453: an id a call of the agent's own had before the run is no copy of it, but was read as one.
  it('holds when one of the run\'s ids is also that of a call the agent had made before, which the reader counts once, and says so', () => {
    const r = sandbox({ repeats: true }).check();
    expect(r.code, r.stderr).toBe(0);
    expect(r.last).toBe(`Practice may move to OpenClaw 2026.10.1: the run's 2 calls (4600 tokens) are in its own state folder, where Practice reads them, and none of them is in the agent's own usage (by their ids; 1 of them also the id of a call the agent had made before, which the reader counts once), which did not rise, then or in the 0.1 s after the run ended: counted once. A Hatchabot release may now move PRACTICE_OPENCLAW (src/openclaw/releaseLabel.mjs) from ${P} to 2026.10.1`);
  });

  // HB-1453: past the ids the reader lists, a copy under the run's ids read as "another turn ran, or other ids".
  it('could not check when the agent has more calls than the usage reader lists by id, and says that is why', () => {
    const r = sandbox({ many: true, keeps: 'both' }).check();
    expect(r).toMatchObject({ code: 3, last: `Practice stays on OpenClaw ${P}: could not check: the agent's own usage rose by 4600 tokens in 2 calls while the practice ran, and the agent has more calls than the usage reader lists by id (100000), too many for its ids to tell them apart. Run the gate again` });
  });

  // HB-1453: a fall read "by -5000 tokens in -1 calls".
  it('says the agent\'s own usage fell, in plain numbers, when it falls in the moment after the run ends', () => {
    const r = sandbox({ later: 'drop' }).check();
    expect(r).toMatchObject({ code: 3, last: `Practice stays on OpenClaw ${P}: could not check: the agent's own usage changed after the run ended (it fell by 5000 tokens and 1 call within 0.1 s): this release may keep a copy of the run there a moment later, or another turn ran. Run the gate again` });
    // Its calls' ids alone, in words that read (review: "(in its calls' ids, not their totals within 3 s)").
    const ids = sandbox({ later: 'rename' }).check();
    expect(ids).toMatchObject({ code: 3, last: `Practice stays on OpenClaw ${P}: could not check: the agent's own usage changed after the run ended (its calls' ids changed within 0.1 s, not their totals): this release may keep a copy of the run there a moment later, or another turn ran. Run the gate again` });
  });

  // HB-1453: a settle of any length was waited out, with nothing to end it.
  it('refuses a settle longer than a minute before anything is asked of the container', () => {
    const s = sandbox();
    const r = s.check('2026.10.1', ['--settle-ms', '60001']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('[--settle-ms <ms, at most 60000>]');
    expect(existsSync(join(s.root, 'docker.log'))).toBe(false);
  });

  // Review (L1): a run cut off at its limit, its calls in its state folder, passed as "counted once".
  it('could not check when the practice did not finish, wherever its calls were', () => {
    const r = sandbox({ ends: 'timeout' }).check();
    expect(r.code).toBe(3);
    expect(r.last).toBe(`Practice stays on OpenClaw ${P}: could not check: the practice did not finish (timeout), and a run cut short tells nothing of where a finished one is kept. Check the agent's AI source, then run the gate again`);
  });

  // Its whole 75 s from the first read's end, as the docker stand-in timed it before it exited, whatever
  // the read took: a deadline taken after the read can be no less, and one taken before it falls short
  // by the time the read took, a few milliseconds at the least. No read made slow, so no machine is too
  // slow for it (HB-1631).
  it('gives the practice its whole time from after the first usage read, however long that took', () => {
    const s = sandbox();
    expect(s.check().code).toBe(0);
    const t = s.timings(), firstRead = t.find((x) => x.readEnded)!.readEnded!, deadline = t.find((x) => x.practiceExpiresAt)!.practiceExpiresAt!;
    expect(deadline - firstRead).toBeGreaterThanOrEqual(75_000);
  });

  // Review (L2): with the agent's own transcripts where the usage reader does not read, before and after
  // were both nothing, and the check passed as "counted once" by default.
  it('could not check when the usage reader sees none of the agent\'s turns, or not the gate\'s ask', () => {
    const none = sandbox({ seen: 'none' }).check();
    expect(none).toMatchObject({ code: 3, last: `Practice stays on OpenClaw ${P}: could not check: the usage reader sees none of this agent's turns on OpenClaw 2026.10.1` });
    const s = sandbox({ seen: 'before' });
    const missed = s.check('2026.10.1', ['--ask-at', String(Date.now() - 1000)]);
    expect(missed).toMatchObject({ code: 3, last: `Practice stays on OpenClaw ${P}: could not check: the usage reader does not see this agent's last turn, the gate's ask, on OpenClaw 2026.10.1` });
    // Nothing was run.
    expect(s.calls().some((c) => c.includes('bash') && c.includes('-s'))).toBe(false);
    expect(s.check('2026.10.1', ['--ask-at', String(Date.now() - 120_000)]).code).toBe(0);
  });

  it('does not hold when the run keeps its transcript somewhere Practice does not read', () => {
    const r = sandbox({ keeps: 'own' }).check();
    expect(r.code).toBe(1);
    expect(r.last).toBe(`Practice stays on OpenClaw ${P}: the run's transcript is not in its state folder, where Practice reads what a run spent (it had only what the run reported, 140 tokens)`);
  });

  it('could not check on another release than the one asked about, or under a CLI harness, runs nothing, and says why', () => {
    const other = sandbox({ runs: '2026.10.2' }).check('2026.10.1');
    expect(other).toMatchObject({ code: 3, last: `Practice stays on OpenClaw ${P}: could not check: the agent's container runs OpenClaw 2026.10.2, not 2026.10.1: nothing was run` });
    const harness = sandbox({ harness: true }).check();
    expect(harness.code).toBe(3);
    expect(harness.last).toBe(`Practice stays on OpenClaw ${P}: could not check: Practice cannot run on this agent's model (it has none, or a CLI harness runs it rather than OpenClaw itself): nothing was run. Run the gate again with --profile and an AI source OpenClaw runs itself`);
  });

  it('refuses a release not named as openclaw --version names one', () => {
    const s = sandbox();
    const r = s.check('latest');
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Practice runs only on an OpenClaw release named as openclaw --version names one.');
    expect(existsSync(join(s.root, 'docker.log'))).toBe(false);
  });

  it('refuses a modern candidate missing its engine label before creating an agent', () => {
    const s = sandbox({ engine: '' });
    const { code, out } = s.gate();
    expect(code).toBe(1);
    expect(out).toContain('embed-engine label');
    expect(existsSync(join(s.root, 'hatchabot.log'))).toBe(false);
  });

  it('the gate runs the practice turn on a prefixed candidate release and says at the end that Practice may move to it', () => {
    const s = sandbox({ label: 'v2026.10.1' });
    const { code, out } = s.gate();
    expect(out).toMatch(new RegExp(`▸ ${STEP} … ok \\(\\d+s\\)`));
    expect(out).toContain(`✓ ${STEP}`);
    expect(out).toContain(`Results (21 passed, 0 failed) for hatchabot-runtime:2026.10.1:`);
    // HB-1601: the agent's plugins held to what Hatchabot relies on, and one search through its running gateway.
    expect(out).toContain('✓ every plugin Hatchabot relies on is on the agent: still bundled by this OpenClaw, or installed from the image');
    expect(out).toContain("✓ a web search through the agent's running gateway is answered by duckduckgo");
    expect(out).toContain(`\n${move('8 s')}\n`);
    // Its own usage read once more, 8 s after the run's end (review, N1).
    const reads = s.timings().filter((t) => t.readEnded).map((t) => t.readEnded!);
    expect(reads.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...reads.slice(1).map((t, i) => t - reads[i]!))).toBeGreaterThanOrEqual(8000);
    // When its ask began, by the container's clock, which the transcripts' times come from (review).
    expect(s.calls()).toContainEqual(['exec', CONTAINER, 'date', '+%s%3N']);
    expect(out).toContain('✅ hatchabot-runtime:2026.10.1 passes the gate.');
    expect(code).toBe(0);
    expect(readFileSync(join(s.root, 'hatchabot.log'), 'utf8')).toMatch(/^delete fixture-id --yes$/m);
  }, 150_000);

  it.each([
    ['--lint', '', 0],
    ['--post-upgrade', 'not JSON', 0],
    ['--lint', '{}', 0],
    ['--lint', '\0{"findings":[]}\0', 0],
    ['--post-upgrade', '{"findings":[{"message":"upgrade incomplete"}]}', 0],
    ['--post-upgrade', '{"findings":{}}', 0],
    ['--lint', '{"findings":[]}', 1],
    ['--post-upgrade', '{"findings":[]}', 1],
    ['--lint', '{"findings":[{"message":"broken setting"}]}', 0],
  ] as const)('fails the gate for doctor %s returning %j with exit %i', (mode, body, status) => {
    const s = sandbox();
    writeFileSync(join(s.agentDir, mode), JSON.stringify({ body, status }));
    const { code, out } = s.gate({ noTsx: true });
    expect(out).toMatch(/^  ✗ openclaw doctor accepts the config .*$/m);
    expect(s.calls().filter(call => call.includes('doctor'))).toEqual([
      ['exec', CONTAINER, 'openclaw', 'doctor', '--lint', '--severity-min', 'error', '--json'],
      ['exec', CONTAINER, 'openclaw', 'doctor', '--post-upgrade', '--json'],
    ]);
    expect(out).toContain(mode);
    expect(out).not.toContain('passes the gate.');
    expect(code).toBe(1);
  }, 150_000);

  it('fails candidate search when the agent and gateway use DuckDuckGo on a healthy Brave fleet', () => {
    const { code, out } = sandbox().gate({ noTsx: true, braveFleet: true });
    expect(code).toBe(1);
    expect(out).toContain('it searched with duckduckgo, not brave');
    expect(out).not.toContain('passes the gate.');
  }, 150_000);

  it('fails an otherwise passing gate when the final delete leaves the practice agent behind', () => {
    const s = sandbox();
    writeFileSync(join(s.root, 'refuse-delete'), '');
    const { code, out } = s.gate();
    expect(out).toContain('Results (21 passed, 0 failed)');
    expect(code).toBe(1);
    expect(out).toMatch(/Could not delete .+ \(fixture-id\)/);
    expect(out).not.toContain('passes the gate.');
  }, 150_000);

  // The owner's choice (2026-11-24): the gate judges whether the image is ready for agents, and Practice
  // refuses itself, in words of its own, on a release it does not run on. Its step warns, never fails.
  it.each([
    ['would be counted twice', { keeps: 'both' as const }, `Practice stays on OpenClaw ${P}: ${TWICE}`],
    ['could not be checked (the usage reader does not see its ask)', { seen: 'before' as const }, `Practice stays on OpenClaw ${P}: could not check: the usage reader does not see this agent's last turn, the gate's ask, on OpenClaw 2026.10.1`],
    // HB-1453: a container date that prints seconds alone gave an ask time 1000 times too early, which every turn was after.
    ['could not be checked (the usage reader does not see its ask, by a container clock in seconds)', { seen: 'before' as const, date: 'seconds' as const }, `Practice stays on OpenClaw ${P}: could not check: the usage reader does not see this agent's last turn, the gate's ask, on OpenClaw 2026.10.1`],
    ['could not be checked (a CLI harness)', { harness: true }, `Practice stays on OpenClaw ${P}: could not check: Practice cannot run on this agent's model (it has none, or a CLI harness runs it rather than OpenClaw itself): nothing was run. Run the gate again with --profile and an AI source OpenClaw runs itself`],
    // Review: the closing line names the release Practice stays on here too.
    ['could not be checked (no tsx where the gate runs)', { noTsx: true }, `Practice stays on OpenClaw ${P}: could not check: no node_modules/.bin/tsx in <repo>: run npm ci there first`],
    // Review: a check that stopped (a throw, a wrong call) left its last line as the verdict.
    ['could not be checked (the check stopped)', { crashes: true }, `Practice stays on OpenClaw ${P}: could not check: the practice check stopped (TypeError: a made-up crash)`],
  ])('the gate warns, and still passes its candidate, when the practice turn %s, and says Practice stays where it is', (_, opts, expected) => {
    const s = sandbox(opts as Parameters<typeof sandbox>[0]);
    const { code, out, from } = s.gate(opts as { noTsx?: boolean; crashes?: boolean });
    const words = expected.replace('<repo>', () => from);
    expect(out).toContain(`▸ ${STEP} … WARNING — ${words}\n`);
    expect(out).toContain(`⚠ ${STEP} — ${words}`);
    // A checkout that cannot run tsx cannot read the relied-on plugins either: a second warning, and the search still runs.
    const noList = (opts as { noTsx?: boolean; crashes?: boolean }).noTsx || (opts as { crashes?: boolean }).crashes;
    expect(out).toContain(`Results (${noList ? '19 passed, 0 failed, 2 warned' : '20 passed, 0 failed, 1 warned'}) for hatchabot-runtime:2026.10.1:`);
    expect(out).toContain(`\n${words}\n`);
    expect(out).toContain('✅ hatchabot-runtime:2026.10.1 passes the gate.');
    expect(code).toBe(0);
  }, 150_000);
});
