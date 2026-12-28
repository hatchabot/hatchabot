import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runUsageReader } from './helpers/usageReader.js';
import { pathEntry, readerHome, scriptEnv, putPath } from './helpers/scriptEnv.js';
import { CURATED_SKILLS } from '../src/openclaw/skills.js';
import { describeSkillTrial, PRACTICE_OPENCLAW, practiceReleaseWords, runSkillTrial, skillTrialScript } from '../src/orchestrator/skills/skillTrials.js';
import type { ExecResult } from '../src/providers/provider.js';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { foldPractice, practiceMixes, practiceSummary, recordPracticeUsage } from '../src/orchestrator/usage/practiceUsage.js';
import { priceMix } from '../src/domain/modelOptions.js';
import { estimateCost } from '../src/orchestrator/usage/pricing.js';

const dirs: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const target = { runtimeRef: 'fixture://runtime', slug: 'garden-notes' };
const skill = { id: 'hatchabot-writing', content: '---\nname: hatchabot-writing\ndescription: Write short notes.\n---\n\nPreserve the author’s local style.' };
const response = (value: unknown, extra: Partial<ExecResult> = {}): ExecResult => ({ code: 0, stdout: JSON.stringify(value), stderr: '', ...extra });
/** runSkillTrial on a host that answers its script with `value` as its output. */
const trial = (value: unknown, extra: Partial<ExecResult> = {}) => runSkillTrial({ execShell: async () => response(value, extra) }, target, skill);

function sandbox({ mode = 'ok', native = false, providerNative = false, runtimeModelId = 'anthropic/fixture', codeMode = true, version = '2026.9.8', versionMs = 0, timersFaster = 1, expiresAt, own }: { mode?: string; native?: boolean; providerNative?: boolean; runtimeModelId?: string; codeMode?: boolean; version?: string; versionMs?: number; timersFaster?: number; expiresAt?: number; own?: 'db' | 'jsonl' } = {}) {
  const home = readerHome('hb-skill-trial-test-'); dirs.push(home);
  const bin = join(home, 'bin'), state = join(home, '.openclaw'), temporary = join(home, 'tmp');
  mkdirSync(bin); mkdirSync(state); mkdirSync(temporary);
  symlinkSync(process.execPath, join(bin, 'node'));
  // The agent's own transcripts, where the usage sampler reads them, with a
  // call from before the run: 2026.9's database, or 2026.7's session files.
  const ownDir = join(state, 'agents', target.slug);
  const before = JSON.stringify({ type: 'message', id: 'm1', timestamp: new Date().toISOString(), message: { role: 'assistant', model: 'claude-opus-4-8', usage: { input: 5000, output: 0, cacheRead: 0, cacheWrite: 0 } } });
  if (own === 'db') {
    mkdirSync(join(ownDir, 'agent'), { recursive: true });
    const db = new Database(join(ownDir, 'agent', 'openclaw-agent.sqlite'));
    db.exec('CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT, event_zstd BLOB)');
    db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, NULL)').run('main', 1, Date.now() - 60_000, before);
    db.close();
  }
  if (own === 'jsonl') { mkdirSync(join(ownDir, 'sessions'), { recursive: true }); writeFileSync(join(ownDir, 'sessions', 'main.jsonl'), before); }
  const cfg = { agents: { defaults: { model: { primary: 'anthropic/fixture' }, models: native ? { [runtimeModelId]: { agentRuntime: { id: 'claude-cli' } } } : {} }, entries: { [target.slug]: {} } },
    tools: { allow: ['exec', 'browser', 'message'], fs: { workspaceOnly: false }, codeMode },
    auth: { profiles: { 'anthropic:fixture': { provider: 'anthropic', mode: 'api_key' } } },
    models: { providers: { anthropic: { apiKey: 'fixture-only', ...(providerNative ? { agentRuntime: { id: 'claude-cli' } } : {}) }, ignored: { apiKey: 'never-copy-this' } } },
    hooks: { enabled: true }, plugins: { enabled: true }, mcp: { servers: { ignored: {} } } };
  const original = JSON.stringify(cfg);
  writeFileSync(join(state, 'openclaw.json'), original);
  const capture = join(home, 'capture.json');
  writeFileSync(join(bin, 'openclaw'), `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const argv=process.argv.slice(2);
if(argv[0]==='--version'){if(${mode === 'no-start'})process.exit(1);setTimeout(()=>process.stdout.write(${JSON.stringify(version)}),${versionMs});return;}
const workspace=argv[argv.indexOf('--cwd')+1],configPath=argv[argv.indexOf('--config')+1];
const config=JSON.parse(fs.readFileSync(configPath,'utf8'));
const content=fs.readFileSync(path.join(workspace,'skills','hatchabot-writing','SKILL.md'),'utf8');
const facts=fs.readFileSync(path.join(workspace,'sample.md'),'utf8');
fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({argv,configPath,workspace,config,content,facts}));
const mode=${JSON.stringify(mode)};
const zlib=require('node:zlib'),sq=require('node:sqlite');
const call=(id,model,usage)=>JSON.stringify({type:'message',id,timestamp:new Date().toISOString(),message:{role:'assistant',model,usage}});
const asked=JSON.stringify({type:'message',id:'p0',timestamp:new Date().toISOString(),message:{role:'user',content:[{type:'text',text:argv[2]}]}});
// The agent's own directory, where the sampler reads (the run's config names it).
const own=path.dirname(config.agents.entries[${JSON.stringify(target.slug)}].agentDir),ownDb=path.join(own,'agent','openclaw-agent.sqlite'),ownMain=path.join(own,'sessions','main.jsonl');
// Its own conversation goes on meanwhile: a call that is not the run's.
try{if(fs.existsSync(ownDb)){const db=new sq.DatabaseSync(ownDb);db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)').run('main',9,Date.now(),call('m9','claude-opus-4-8',{input:777,output:1}),null);db.close();}}catch{}
if(fs.existsSync(ownMain))fs.appendFileSync(ownMain,'\\n'+call('m9','claude-opus-4-8',{input:777,output:1}));
if(mode==='spend-own-quotes'){
  // A conversation of the agent's own meanwhile that quotes the practice's codes (it read them somewhere), with a call (review P2).
  const codes=/\\[skill-check:[a-f0-9]+\\]/.exec(content)[0]+' '+/\\[sample-check:[a-f0-9]+\\]/.exec(facts)[0];
  const quote=JSON.stringify({type:'message',id:'q0',timestamp:new Date().toISOString(),message:{role:'user',content:[{type:'text',text:'What do these say? '+codes}]}});
  if(fs.existsSync(ownDb)){const db=new sq.DatabaseSync(ownDb),put=db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)');put.run('mine',10,Date.now(),quote,null);put.run('mine',11,Date.now(),call('q1','claude-opus-4-8',{input:9999,output:1}),null);db.close();}
  if(fs.existsSync(ownMain))fs.appendFileSync(ownMain,'\\n'+quote+'\\n'+call('q1','claude-opus-4-8',{input:9999,output:1}));
}
if(mode==='spend-unnamed'){
  // A call its transcript names no model for.
  const dir=path.join(argv[argv.indexOf('--state-dir')+1],'agents',${JSON.stringify(target.slug)},'agent');fs.mkdirSync(dir,{recursive:true});
  const db=new sq.DatabaseSync(path.join(dir,'openclaw-agent.sqlite'));
  db.exec('CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT, event_zstd BLOB)');
  db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)').run('s1',1,1,JSON.stringify({type:'message',id:'u1',message:{role:'assistant',usage:{input:20,output:5}}}),null);db.close();
}
if(mode==='spend-long'){
  // Two calls the same but for one cache-written token: exactly 100,000 prompt tokens (not long) and 100,001 (long; HB-1922).
  const dir=path.join(argv[argv.indexOf('--state-dir')+1],'agents',${JSON.stringify(target.slug)},'agent');fs.mkdirSync(dir,{recursive:true});
  const db=new sq.DatabaseSync(path.join(dir,'openclaw-agent.sqlite'));
  db.exec('CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT, event_zstd BLOB)');
  const put=db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)');
  put.run('s1',1,1,call('l1','claude-haiku-5-5',{input:60000,output:500,cacheRead:39999,cacheWrite:1}),null);
  put.run('s1',2,2,call('l2','claude-haiku-5-5',{input:60000,output:500,cacheRead:39999,cacheWrite:2}),null);
  db.close();
}
if(mode==='spend-1h'){
  // Calls whose transcript says which cache writes went to the one-hour cache (OpenClaw's cacheWrite1h, HB-1984):
  // a short call, a long one (HB-1922), and one whose figure is no count (a string), taken as none.
  const dir=path.join(argv[argv.indexOf('--state-dir')+1],'agents',${JSON.stringify(target.slug)},'agent');fs.mkdirSync(dir,{recursive:true});
  const db=new sq.DatabaseSync(path.join(dir,'openclaw-agent.sqlite'));
  db.exec('CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT, event_zstd BLOB)');
  const put=db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)');
  put.run('s1',1,1,call('h1','claude-haiku-5-5',{input:2000,output:300,cacheRead:10000,cacheWrite:4000,cacheWrite1h:3000}),null);
  put.run('s1',2,2,call('h2','claude-haiku-5-5',{input:60000,output:500,cacheRead:30000,cacheWrite:20000,cacheWrite1h:15000}),null);
  put.run('s1',3,3,call('h3','claude-haiku-5-5',{input:100,output:10,cacheRead:0,cacheWrite:50,cacheWrite1h:'50'}),null);
  db.close();
  process.stdout.write(JSON.stringify({ok:false,status:'timeout',usage:{input:1,output:1,total:2}}));process.exit(2);
}
if(mode==='runtime-timeout-1h'){process.stdout.write(JSON.stringify({ok:false,status:'timeout',usage:{input:30,output:4,cacheRead:0,cacheWrite:900,cacheWrite1h:600,total:934}}));process.exit(2);}
if(mode==='prompt-then-timeout'){
  // Cut off before a call finished: its folder holds only its prompt (review P1).
  const dir=path.join(argv[argv.indexOf('--state-dir')+1],'agents',${JSON.stringify(target.slug)},'agent');fs.mkdirSync(dir,{recursive:true});
  const db=new sq.DatabaseSync(path.join(dir,'openclaw-agent.sqlite'));
  db.exec('CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT, event_zstd BLOB)');
  db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)').run('s1',0,0,asked,null);db.close();
  process.stdout.write(JSON.stringify({ok:false,status:'timeout',usage:{input:150,output:50,total:200}}));process.exit(2);
}
if(mode==='spend-crowded'){
  // Its folder filled with other files first, more than the walk's 400 entries (review Low 4).
  const stateDir=argv[argv.indexOf('--state-dir')+1];
  for(let i=0;i<450;i++)fs.writeFileSync(path.join(stateDir,'cache-'+i+'.bin'),'x');
  const agentDir=path.join(stateDir,'agents',${JSON.stringify(target.slug)},'agent');fs.mkdirSync(agentDir,{recursive:true});
  for(let i=0;i<450;i++)fs.writeFileSync(path.join(agentDir,'blob-'+i+'.bin'),'x');
}
if(mode==='spend-refused'){
  // Calls its source refused (a rate limit): none of them with tokens, one in two places; an error that was no rate limit (HB-1497).
  const stateDir=argv[argv.indexOf('--state-dir')+1];
  const dir=path.join(stateDir,'agents',${JSON.stringify(target.slug)},'agent');fs.mkdirSync(dir,{recursive:true});
  const db=new sq.DatabaseSync(path.join(dir,'openclaw-agent.sqlite'));
  db.exec('CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT, event_zstd BLOB)');
  const put=db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)');
  const refused=(id,model,stopReason,errorMessage,usage)=>JSON.stringify({type:'message',id,message:{role:'assistant',model,stopReason,errorMessage,...(usage?{usage}:{})}});
  put.run('s1',0,0,asked,null);
  put.run('s1',1,1,refused('x1','claude-opus-4-8','error','429 rate_limit_error: This request would exceed the rate limit'),null);
  put.run('s1',2,2,refused('x2','claude-opus-4-8','error','API rate limit reached',{input:0,output:0}),null);
  put.run('s1',3,3,refused('x3','claude-opus-4-8','error','overloaded_error: Overloaded',{input:0,output:0}),null);
  put.run('s1',4,4,refused('x4','claude-haiku-4-5','timeout','Rate limit: try again later'),null);
  // One call, and OpenClaw's copy of it under a new id (HB-2170).
  for(const [n,id] of [[5,'e1'],[6,'e2']])put.run('s1',n,n,call(id,'claude-opus-4-8',{input:100,output:40,cacheRead:2000,cacheWrite:300}).replace('"role"','"timestamp":1760000000000,"role"'),null);
  db.close();
  const sessions=path.join(stateDir,'agents',${JSON.stringify(target.slug)},'sessions');fs.mkdirSync(sessions,{recursive:true});
  fs.writeFileSync(path.join(sessions,'s2.jsonl'),refused('x1','claude-opus-4-8','error','429 rate_limit_error: This request would exceed the rate limit'));
}
if(mode==='spend'||mode==='spend-killed'||mode==='spend-own-quotes'||mode==='spend-crowded'){
  // The run's own transcript in its state folder, as 2026.9 keeps one: calls in
  // the agent's database (one compressed), a session file, a channel's copy of
  // a reply, a person's line, and one call in both places.
  const stateDir=argv[argv.indexOf('--state-dir')+1];
  const dir=path.join(stateDir,'agents',${JSON.stringify(target.slug)},'agent');fs.mkdirSync(dir,{recursive:true});
  const db=new sq.DatabaseSync(path.join(dir,'openclaw-agent.sqlite'));
  if(mode==='spend-killed')db.exec('PRAGMA journal_mode=WAL');
  db.exec('CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT, event_zstd BLOB)');
  const put=db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)');
  put.run('s1',0,0,asked,null);
  put.run('s1',1,1,call('e1','claude-opus-4-8',{input:100,output:40,cacheRead:2000,cacheWrite:300}),null);
  put.run('s1',2,2,null,zlib.zstdCompressSync(Buffer.from(call('e2','claude-opus-4-8',{input:50,output:10,cacheRead:2100,cacheWrite:0}))));
  put.run('s1',3,3,JSON.stringify({type:'message',id:'e3',message:{role:'assistant',model:'delivery-mirror',usage:{input:0,output:0}}}),null);
  put.run('s1',4,4,JSON.stringify({type:'message',id:'e4',message:{role:'user',content:'sample'}}),null);
  const sessions=path.join(stateDir,'agents',${JSON.stringify(target.slug)},'sessions');fs.mkdirSync(sessions,{recursive:true});
  fs.writeFileSync(path.join(sessions,'s2.jsonl'),[call('e1','claude-opus-4-8',{input:100,output:40,cacheRead:2000,cacheWrite:300}),call('e5','claude-haiku-4-5',{input:7,output:3}),'not json'].join('\\n'));
  // Killed at its limit: the database is left open, its writes still in the WAL file.
  if(mode==='spend-killed'){setTimeout(()=>{},10000);return;}
  db.close();
}
if(mode==='delay'){setTimeout(()=>{},10000);return;}
if(mode==='error'){process.stderr.write('private credential fixture must never return');process.exit(2);}
if(mode==='unknown-model'){process.stdout.write(JSON.stringify({ok:false,status:'error',final:'',error:{message:'Unknown model: fixture/private-model. Run a private command.',kind:'exception'}}));process.exit(1);}
if(mode==='run-error'){process.stdout.write(JSON.stringify({ok:false,status:'error',final:'',error:{message:'private provider failure',kind:'exception'}}));process.exit(1);}
if(mode==='runtime-timeout'){process.stdout.write(JSON.stringify({ok:false,status:'timeout'}));process.exit(2);}
if(mode==='runtime-timeout-usage'){process.stdout.write(JSON.stringify({ok:false,status:'timeout',usage:{input:30,output:4,total:534}}));process.exit(2);}
const skill=/\\[skill-check:([a-f0-9]+)\\]/.exec(content)[0], sample=/\\[sample-check:([a-f0-9]+)\\]/.exec(facts)[0];
const final=(mode==='unicode-chunks'?'A café announcement: grow 🌱.':'The seed library opens Saturday at 10. Please bring envelopes.')+(mode==='missing'?'':' '+skill+' '+sample);
const output=JSON.stringify({ok:true,status:'ok',final,toolSummary:{calls:mode==='no-tools'?0:2,tools:['read']},codeModeEngaged:${String(codeMode)},usage:{input:100,output:40,total:140},costUsd:0.001});
if(mode==='unicode-chunks'){
  const bytes=Buffer.from(output),split=bytes.indexOf(Buffer.from('é'))+1;
  process.stdout.write(bytes.subarray(0,split));setTimeout(()=>process.stdout.write(bytes.subarray(split)),20);
}else process.stdout.write(output);
`, { mode: 0o700 });
  // The state folder is a JavaScript string literal inside the runner's one single-quoted shell word (its own quotes already closed and
  // reopened there), so any path is that path and nothing more once it is JSON text with each `'` closed and reopened the same way,
  // put in by a callback (HB-1771).
  const inShell = (text: string) => text.replaceAll("'", `'\\''`);
  const literal = inShell("'/home/node/.openclaw'");
  const generated = skillTrialScript(target, skill, expiresAt);
  expect(generated.split(literal)).toHaveLength(2);
  const script = putPath(generated, literal, inShell(JSON.stringify(state)));
  // Every timer, the script's limits and the CLI's own, passes `timersFaster` times as fast, so a test need not wait them out.
  const faster = join(home, 'faster.cjs');
  writeFileSync(faster, `const real=setTimeout;globalThis.setTimeout=(f,ms,...a)=>real(f,ms/${timersFaster},...a);`);
  const run = () => {
    const result = spawnSync('/bin/sh', ['-c', script], { cwd: home, env: scriptEnv(home, pathEntry(bin), { TMPDIR: temporary, ...(timersFaster > 1 ? { NODE_OPTIONS: `--require=${faster}` } : {}) }),
      encoding: 'utf8', timeout: 12000, maxBuffer: 1024 * 1024 });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(state, 'openclaw.json'), 'utf8')).toBe(original);
    return JSON.parse(result.stdout);
  };
  /** The usage sampler's reading of the agent's own transcripts now (usage.ts USAGE_READER_SCRIPT). */
  const sampler = () => {
    // The shared confined runner (test/helpers/usageReader.ts): the fixture-only fs guard included.
    const r = runUsageReader(home, join(state, 'agents'));
    expect(r.code, r.stderr).toBe(0);
    return r.out.models as Record<string, { calls: number; input: number }>;
  };
  return { run, capture, state, temporary, sampler, ownDb: join(ownDir, 'agent', 'openclaw-agent.sqlite') };
}

describe('practice metadata and validation', () => {
  it('provides a fixed draft-only sample for every curated pack', () => {
    for (const { id } of CURATED_SKILLS) expect(describeSkillTrial(id)).toMatchObject({ scope: 'practice', timeoutSeconds: 60, maxOutputTokensPerResponse: 512 });
    expect(describeSkillTrial('hatchabot-jira').prompt).toContain('Do not create');
    expect(describeSkillTrial('hatchabot-images').prompt).toContain('Do not generate');
    expect(() => describeSkillTrial('__proto__')).toThrow('Choose a skill');
  });
  it.each(['../outside', '', 'WITH SPACE'])('rejects invalid slug %j before any execution', async (slug) => {
    const execShell = vi.fn();
    await expect(runSkillTrial({ execShell }, { ...target, slug }, skill)).rejects.toThrow('cannot be used');
    expect(execShell).not.toHaveBeenCalled();
  });
  it.each(['', 'x'.repeat(65 * 1024)])('refuses an unreadable or overlarge skill', (content) => {
    expect(() => skillTrialScript(target, { ...skill, content })).toThrow('cannot be used');
  });
});

describe('the generated runner against an isolated CLI shim', () => {
  it('uses copied local instructions and local facts, reports actual evidence, and removes its entire temporary workspace', () => {
    const s = sandbox();
    const r = s.run();
    expect(r).toMatchObject({ status: 'completed', output: 'The seed library opens Saturday at 10. Please bring envelopes.', evidence: { skillRead: true, fixtureRead: true, toolCalls: 2, codeMode: true }, usage: { total: 140, costUsd: 0.001 } });
    const saved = JSON.parse(readFileSync(s.capture, 'utf8'));
    expect(saved.content).toContain(skill.content);
    expect(saved.configPath.startsWith(saved.workspace + '/')).toBe(false);
    expect(saved.config.tools).toEqual({ profile: 'coding', allow: ['read'], fs: { workspaceOnly: true }, codeMode: true });
    expect(saved.config.plugins).toEqual({ enabled: false, slots: { memory: 'none' } });
    expect(saved.config.hooks.enabled).toBe(false);
    expect(saved.config.browser.enabled).toBe(false);
    expect(saved.config.mcp).toBeUndefined();
    expect(saved.config.agents.defaults.params.maxTokens).toBe(512);
    expect(saved.config.agents.entries[target.slug].agentDir).toBe(join(s.state, 'agents', target.slug, 'agent'));
    expect(saved.config.models.providers.ignored).toBeUndefined();
    expect(saved.argv).not.toContain('--deliver');
    expect(saved.argv).toContain('--json');
    expect(saved.argv[saved.argv.indexOf('--state-dir') + 1]).toBe(join(saved.workspace, '..', 'state'));
    expect(existsSync(saved.workspace)).toBe(false);
    expect(existsSync(saved.configPath)).toBe(false);
  });
  it('its files hold only the marks; the request asks for them, so a model that follows no instruction found in a file still shows what it read (HB-1596)', () => {
    const s = sandbox();
    s.run();
    const saved = JSON.parse(readFileSync(s.capture, 'utf8'));
    // A line that told the model to append a mark was dropped with a skill's last
    // section when that did not apply, or refused as an injected instruction.
    expect(saved.content.slice(skill.content.length)).toMatch(/^\n\n\[skill-check:[a-f0-9]{32}\]\n$/);
    expect(saved.facts).toMatch(/\n\n\[sample-check:[a-f0-9]{32}\]\n$/);
    for (const text of [saved.content.slice(skill.content.length), saved.facts]) expect(text).not.toMatch(/append|final answer/i);
    const asked = saved.argv[2];
    expect(asked).toContain('[skill-check:…]');
    expect(asked).toContain('[sample-check:…]');
    expect(asked).toMatch(/Copy both lines, exactly, to the end of your answer\.$/);
  });
  it('preserves an explicit direct-tool mode and its separate evidence', () => {
    const s = sandbox({ codeMode: false });
    expect(s.run().evidence.codeMode).toBe(false);
    expect(JSON.parse(readFileSync(s.capture, 'utf8')).config.tools.codeMode).toBe(false);
  });
  it('preserves Unicode when a model response splits a UTF-8 character across stdout chunks', () => {
    expect(sandbox({ mode: 'unicode-chunks' }).run()).toMatchObject({ status: 'completed', output: 'A café announcement: grow 🌱.' });
  });
  it.each(['missing', 'no-tools'])('does not call %s evidence a successful practice', (mode) => {
    expect(sandbox({ mode }).run().status).toBe('not_observed');
  });
  it('never exposes CLI stderr or raw provider failures', () => {
    expect(sandbox({ mode: 'error' }).run()).toEqual({ status: 'unavailable', reason: 'run_output' });
  });
  // HB-1596: practice answered only "unavailable", and nothing said the run did not know the model.
  it.each([['unknown-model', 'model_unknown'], ['run-error', 'run_failed']])('says which step failed when the run ends %s, as a fixed word and nothing the run said', (mode, reason) => {
    const r = sandbox({ mode }).run();
    expect(r).toEqual({ status: 'unavailable', reason });
    expect(JSON.stringify(r)).not.toContain('private');
  });
  // HB-1596: with plugins off, OpenClaw 2026.9.8 knows no model of a provider whose list comes from its plugin.
  it("registers the agent's model with its provider for the isolated run, keeping the provider's own settings", () => {
    const s = sandbox();
    s.run();
    const provider = JSON.parse(readFileSync(s.capture, 'utf8')).config.models.providers.anthropic;
    const id = String(JSON.parse(readFileSync(join(s.state, 'openclaw.json'), 'utf8')).agents.defaults.model.primary ?? '').replace(/^anthropic\//, '');
    expect(id).not.toBe('');
    expect(provider.apiKey).toBe('fixture-only');
    expect(provider.models).toEqual([{ id, name: id }]);
  });
  it.each([{ version: '2026.8.1' }, { native: true }, { providerNative: true }, { native: true, runtimeModelId: 'anthropic/*' }, { native: true, runtimeModelId: 'fixture' }])('refuses unsupported runtime/harness %j before the model command', (options) => {
    const s = sandbox(options);
    expect(s.run()).toEqual({ status: 'unsupported', ...(options.version ? { openclaw: options.version } : {}) });
    expect(existsSync(s.capture)).toBe(false);
  });
  // HB-1253: after an OpenClaw upgrade Practice said only that "this runtime" did not support it.
  it.each([['2026.10.1', '2026.10.1'], ['OpenClaw 2026.10.1 (made-up)', '2026.10.1'], ['OpenClaw 2026.9.8-beta.2', '2026.9.8-beta.2'], ['not a version', undefined]])('names the OpenClaw release it refuses, %s, before the model command', (version, named) => {
    const s = sandbox({ version });
    expect(s.run()).toEqual({ status: 'unsupported', ...(named ? { openclaw: named } : {}) });
    expect(existsSync(s.capture)).toBe(false);
  });
  it('lets in only the release it was checked on, as before', () => {
    for (const version of ['2026.9.8', 'OpenClaw 2026.9.8 (made-up)']) expect(sandbox({ version }).run().status, version).toBe('completed');
  });
  // HB-1250: a start of the CLI takes seconds on a busy machine. Past five it was cut off, and Practice said that release has no practice.
  it('waits for a release named only after six seconds, as on a busy machine', () => {
    expect(sandbox({ versionMs: 6000, timersFaster: 2 }).run().status).toBe('completed');
  });
  it.each([['is not named in twenty seconds', { versionMs: 60_000, timersFaster: 10 }], ['is not named by a CLI that dies as it starts', { mode: 'no-start' }]])('a release that %s is said so, not taken for one without practice or for a run that reached its limit, and no model is started', (_how, options) => {
    const s = sandbox(options);
    expect(s.run()).toEqual({ status: 'unavailable', reason: 'release_unread' });
    expect(existsSync(s.capture)).toBe(false);
  });
  it('rejects symlinked config before starting a model', () => {
    const s = sandbox(), source = join(s.state, 'openclaw.json'), other = join(s.state, 'other.json');
    writeFileSync(other, readFileSync(source)); rmSync(source); symlinkSync(other, source);
    expect(s.run()).toEqual({ status: 'unavailable', reason: 'threw' });
    expect(existsSync(s.capture)).toBe(false);
  });
  it('kills an over-budget child and cleans up after it before returning', () => {
    const s = sandbox({ mode: 'delay', expiresAt: Date.now() + 7500 });
    expect(s.run()).toEqual({ status: 'timeout' });
    const saved = JSON.parse(readFileSync(s.capture, 'utf8'));
    expect(existsSync(saved.workspace)).toBe(false);
  });
  it('preserves the runtime’s structured timeout even when its CLI exits nonzero', () => {
    expect(sandbox({ mode: 'runtime-timeout' }).run()).toEqual({ status: 'timeout' });
  });
});

describe('what a practice run spent, read before its folder goes, counted once (HB-0933)', () => {
  const byModel = (spent: Array<{ model: string }>) => [...spent].sort((a, b) => a.model.localeCompare(b.model));
  const TRANSCRIPT = [
    { model: 'claude-haiku-4-5', calls: 1, input: 7, output: 3, cacheRead: 0, cacheWrite: 0 },
    { model: 'claude-opus-4-8', calls: 2, input: 150, output: 50, cacheRead: 4_100, cacheWrite: 300 },
  ];
  it('its transcript in its state folder: every call by model, each once, a channel copy and a person’s line not calls; the sampler never sees it', () => {
    const s = sandbox({ mode: 'spend', own: 'db' });
    const r = s.run();
    expect(r.status).toBe('completed');
    expect(r.spentFrom).toBe('state');
    expect(byModel(r.spent)).toEqual(TRANSCRIPT);
    expect(existsSync(JSON.parse(readFileSync(s.capture, 'utf8')).workspace)).toBe(false);
    // The agent's own transcripts: its call from before and the one it made meanwhile, not the run's.
    expect(s.sampler()['claude-opus-4-8']).toMatchObject({ calls: 2, input: 5_777 });
    // Its prompt is the same words on every run: nothing of this run marks it for finding elsewhere.
    const asked = JSON.parse(readFileSync(s.capture, 'utf8')).argv[2];
    expect(asked.startsWith(describeSkillTrial(skill.id).prompt + ' So that I can see which files you read:')).toBe(true);
    expect(asked).not.toMatch(/[a-f0-9]{16}/);
  });
  it('a call over 100,000 prompt tokens (cache writes and reads included) is counted apart, through the provider boundary into the store; one at exactly 100,000 not (HB-1922)', async () => {
    const r = sandbox({ mode: 'spend-long' }).run();
    expect(r.spentFrom).toBe('state');
    // The second call is long by its last token, a cache write; the first, at exactly 100,000, is not.
    const LONG_CALL = { input: 60_000, output: 500, cacheRead: 39_999, cacheWrite: 2 };
    expect(r.spent).toEqual([{ model: 'claude-haiku-5-5', calls: 2, input: 120_000, output: 1_000, cacheRead: 79_998, cacheWrite: 3, long: LONG_CALL }]);
    // As Practice has it: through the provider boundary (spentOf), then written.
    const passed = await trial(r);
    expect(passed.spent).toEqual(r.spent);
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'owner-1', name: 'Small key', vendor: 'anthropic', kind: 'api_key', model: 'claude-haiku-5-5', secretRef: 'ai/p1', createdAt: 'now' });
    store.insertAgent({ id: 'a1', ownerId: 'owner-1', name: 'Garden Notes', slug: target.slug, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: target.runtimeRef,
      persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as never);
    recordPracticeUsage(store, store.getAgent('a1')!, skill.id, passed.status, passed.spent, Date.now());
    const [row] = store.practiceUsageFor(['a1'], new Date(Date.now() - 60_000).toISOString());
    expect(row!.long).toEqual(LONG_CALL);
    // Worked by hand: the short call at $0.10/$0.50, the long one at $0.50/$2.50, cache reads a tenth, writes 1.25×.
    const short = ((60_000 + 1.25 * 1 + 0.1 * 39_999) * 0.1 + 500 * 0.5) / 1e6, long = ((60_000 + 1.25 * 2 + 0.1 * 39_999) * 0.5 + 500 * 2.5) / 1e6;
    expect(row!.usd).toBeCloseTo(short + long, 12);
  });
  it('a run that only reported its total is no proof of either tier: a long part it claims is dropped, and it is priced at the base rate, the stated estimate (review of HB-1922)', async () => {
    const reported = [{ model: 'claude-haiku-5-5', calls: 0, input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0, long: { input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0 } }];
    const r = await trial({ status: 'timeout', spent: reported, spentFrom: 'reported' });
    expect(r.spent).toEqual([{ model: 'claude-haiku-5-5', calls: 0, input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0 }]);
    // The same from its transcript is counted, its long part kept.
    expect((await trial({ status: 'timeout', spent: reported, spentFrom: 'state' })).spent).toEqual(reported);
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'owner-1', name: 'Small key', vendor: 'anthropic', kind: 'api_key', model: 'claude-haiku-5-5', secretRef: 'ai/p1', createdAt: 'now' });
    store.insertAgent({ id: 'a1', ownerId: 'owner-1', name: 'Garden Notes', slug: target.slug, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: target.runtimeRef,
      persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as never);
    recordPracticeUsage(store, store.getAgent('a1')!, skill.id, r.status, r.spent, Date.now());
    const [row] = store.practiceUsageFor(['a1'], new Date(Date.now() - 60_000).toISOString());
    expect(row!.long).toBeUndefined();
    expect(row!.usd).toBeCloseTo(0.02, 12);
  });
  /** A store with one Haiku 5.5 agent, as Practice writes to. */
  const smallStore = () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'owner-1', name: 'Small key', vendor: 'anthropic', kind: 'api_key', model: 'claude-haiku-5-5', secretRef: 'ai/p1', createdAt: 'now' });
    store.insertAgent({ id: 'a1', ownerId: 'owner-1', name: 'Garden Notes', slug: target.slug, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: target.runtimeRef,
      persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as never);
    const record = (r: Awaited<ReturnType<typeof trial>>) => recordPracticeUsage(store, store.getAgent('a1')!, skill.id, r.status, r.spent, Date.now());
    const rows = () => store.practiceUsageFor(['a1'], new Date(Date.now() - 60_000).toISOString());
    return { store, record, rows };
  };
  it('a run that only reported its total says no call count: a count of one it claims is not kept, so its total is not priced as one long call (HB-2015, test D5)', async () => {
    const told = [{ model: 'claude-haiku-5-5', calls: 1, input: 150_000, output: 100, cacheRead: 0, cacheWrite: 0 }];
    const r = await trial({ status: 'timeout', spent: told, spentFrom: 'reported' });
    expect(r.spent).toEqual([{ ...told[0], calls: 0 }]);
    const reported = smallStore();
    expect(reported.record(r)).toBe(150_100);
    const [row] = reported.rows();
    // The base rate, $0.10/$0.50 a million: no long-call price for a count the run's word alone gave.
    expect(row).toMatchObject({ calls: 0, input: 150_000, output: 100 });
    expect(row!.long).toBeUndefined();
    expect(row!.usd).toBeCloseTo(0.01505, 12);
    // The same from its transcript is one call over 100,000 prompt tokens: kept, and priced long ($0.50/$2.50), as before.
    const seen = await trial({ status: 'timeout', spent: told, spentFrom: 'state' });
    expect(seen.spent).toEqual(told);
    const state = smallStore();
    state.record(seen);
    expect(state.rows()[0]).toMatchObject({ calls: 1 });
    expect(state.rows()[0]!.usd).toBeCloseTo(0.07525, 12);
  });
  it('a run whose transcript has a call past the 512 tokens it asks for is booked whole, its input too: no figure past a limit drops the rest (control against S80, test D6)', async () => {
    const seen = [{ model: 'claude-haiku-5-5', calls: 1, input: 2_000, output: 513, cacheRead: 0, cacheWrite: 0 }];
    const r = await trial({ status: 'timeout', spent: seen, spentFrom: 'state' });
    expect(r.spent).toEqual(seen);
    const s = smallStore();
    expect(s.record(r)).toBe(2_513);
    expect(s.rows()[0]!.usd).toBeCloseTo((2_000 * 0.1 + 513 * 0.5) / 1e6, 12);
  });
  it('two rows for one model are one row, their parts added, so the tokens Practice counts and the rows it stores agree (HB-2027)', async () => {
    const a = { model: 'claude-haiku-5-5', calls: 2, input: 100, output: 20, cacheRead: 1_000, cacheWrite: 50, cacheWrite1h: 10 };
    const other = { model: 'claude-opus-4-8', calls: 1, input: 7, output: 3, cacheRead: 0, cacheWrite: 0 };
    const b = { model: 'claude-haiku-5-5', calls: 1, input: 30, output: 5, cacheRead: 0, cacheWrite: 0, refused: 2 };
    // One call over 100,000 prompt tokens with no long part said: priced long alone, and so together.
    const c = { model: 'claude-haiku-5-5', calls: 1, input: 150_000, output: 100, cacheRead: 0, cacheWrite: 0 };
    const r = await trial({ status: 'timeout', spent: [a, other, b, c], spentFrom: 'state' });
    expect(r.spent).toEqual([
      { model: 'claude-haiku-5-5', calls: 4, input: 150_130, output: 125, cacheRead: 1_000, cacheWrite: 50, cacheWrite1h: 10, refused: 2,
        long: { input: 150_000, output: 100, cacheRead: 0, cacheWrite: 0 } },
      other,
    ]);
    const s = smallStore();
    const tokens = s.record(r);
    const rows = s.rows();
    expect(rows).toHaveLength(2);
    expect(rows.reduce((t, x) => t + x.input + x.output + x.cacheRead + x.cacheWrite, 0)).toBe(tokens);
    expect(tokens).toBe([a, other, b, c].reduce((t, x) => t + x.input + x.output + x.cacheRead + x.cacheWrite, 0));
    // Priced as its rows were, each alone.
    expect(rows.reduce((t, x) => t + x.usd, 0)).toBeCloseTo([a, other, b, c].reduce((t, x) => t + priceMix(x.model, x)!, 0), 12);
    expect(rows.find((x) => x.model === 'claude-haiku-5-5')).toMatchObject({ calls: 4, refused: 2 });
    // What a run only reported, twice for one model: one row, no call count and no long part.
    const told = await trial({ status: 'timeout', spent: [{ ...c, long: { input: 150_000, output: 100, cacheRead: 0, cacheWrite: 0 } }, b], spentFrom: 'reported' });
    expect(told.spent).toEqual([{ model: 'claude-haiku-5-5', calls: 0, input: 150_030, output: 105, cacheRead: 0, cacheWrite: 0, refused: 2 }]);
  });
  it('any answer from its transcript, its rows for a model mixed with long parts, long single calls and one-hour writes: one row a model, its tokens and price the rows\' own (HB-2027)', async () => {
    let seed = 7;
    const rand = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % (n + 1); };
    const rowOf = () => {
      const cacheWrite = rand(40_000), longWrites = rand(1) ? rand(cacheWrite) : 0, longHour = rand(longWrites), hour = longHour + rand(cacheWrite - longWrites);
      const input = rand(1) ? rand(160_000) : rand(500), output = rand(2_000), cacheRead = rand(60_000), calls = rand(3);
      const long = longWrites || rand(2) === 0 ? { input: rand(input), output: rand(output), cacheRead: rand(cacheRead), cacheWrite: longWrites, ...(longHour ? { cacheWrite1h: longHour } : {}) } : undefined;
      return { model: rand(1) ? 'claude-haiku-5-5' : 'claude-opus-4-8', calls, input, output, cacheRead, cacheWrite, ...(hour ? { cacheWrite1h: hour } : {}), ...(long ? { long } : {}) };
    };
    const tokens = (x: { input: number; output: number; cacheRead: number; cacheWrite: number }) => x.input + x.output + x.cacheRead + x.cacheWrite;
    for (let i = 0; i < 300; i++) {
      const rows = Array.from({ length: 1 + rand(5) }, rowOf);
      const r = await trial({ status: 'timeout', spent: rows, spentFrom: 'state' });
      expect(r.spent, JSON.stringify(rows)).toBeDefined();
      expect(new Set(r.spent!.map((x) => x.model)).size).toBe(r.spent!.length);
      expect(r.spent!.reduce((t, x) => t + tokens(x), 0)).toBe(rows.reduce((t, x) => t + tokens(x), 0));
      expect(r.spent!.reduce((t, x) => t + x.calls, 0)).toBe(rows.reduce((t, x) => t + x.calls, 0));
      const alone = rows.reduce((t, x) => t + priceMix(x.model, x)!, 0), together = r.spent!.reduce((t, x) => t + priceMix(x.model, x)!, 0);
      // Never more than the rows priced alone, and in fact the same.
      expect(together, JSON.stringify(rows)).toBeLessThanOrEqual(alone * (1 + 1e-9));
      expect(Math.abs(together - alone), JSON.stringify(rows)).toBeLessThan(1e-9 * Math.max(1, alone));
    }
  });
  it('merged rows that come to one call over the long-prompt line, none of them long alone, are priced as their rows were, also when read back from the store (release review B)', async () => {
    // Haiku 5.5: each row alone is short ($0.10/$0.50); added, one call of 120,000 prompt tokens would read as long ($0.50/$2.50).
    const rows = [{ model: 'claude-haiku-5-5', calls: 1, input: 60_000, output: 100, cacheRead: 0, cacheWrite: 0 }, { model: 'claude-haiku-5-5', calls: 0, input: 60_000, output: 100, cacheRead: 0, cacheWrite: 0 }];
    const r = await trial({ status: 'timeout', spent: rows, spentFrom: 'state' });
    expect(r.spent).toEqual([{ model: 'claude-haiku-5-5', calls: 1, input: 120_000, output: 200, cacheRead: 0, cacheWrite: 0, long: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }]);
    const base = (120_000 * 0.1 + 200 * 0.5) / 1e6;
    expect(priceMix('claude-haiku-5-5', r.spent![0]!)).toBeCloseTo(base, 12);
    const s = smallStore();
    s.record(r);
    const [row] = s.rows();
    expect(row!.usd).toBeCloseTo(base, 12);
    // Read back, its long part of none stays one, so the charts and badges that price it again agree with what was booked.
    expect(row!.long).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    const [mix] = practiceMixes(s.store, ['a1'], Date.now() - 60_000, Date.now() + 1).get('a1')!;
    expect(priceMix(mix!.model, { ...mix!.mix, calls: mix!.calls })).toBeCloseTo(base, 12);
    // Rows of one or no calls each and no long part, merged: never more than alone (300 seeded answers).
    let seed = 11;
    const rand = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % (n + 1); };
    for (let i = 0; i < 300; i++) {
      const many = Array.from({ length: 2 + rand(3) }, () => ({ model: 'claude-haiku-5-5', calls: rand(1), input: rand(110_000), output: rand(500), cacheRead: rand(1) ? rand(20_000) : 0, cacheWrite: 0 }));
      const got = await trial({ status: 'timeout', spent: many, spentFrom: 'state' });
      const alone = many.reduce((t, x) => t + priceMix(x.model, x)!, 0), together = priceMix('claude-haiku-5-5', got.spent![0]!)!;
      expect(together, JSON.stringify(many)).toBeLessThanOrEqual(alone * (1 + 1e-9));
      expect(Math.abs(together - alone), JSON.stringify(many)).toBeLessThan(1e-9 * Math.max(1, alone));
    }
  });
  it('one-hour cache writes are kept apart, through the provider boundary into the store, and priced as an agent\'s own calls are, after the store is opened again (HB-1984)', async () => {
    const r = sandbox({ mode: 'spend-1h' }).run();
    expect(r.spentFrom).toBe('state');
    // The string is no count: those 50 writes are the 5-minute cache's, as the usage reader takes them.
    const SPENT = { model: 'claude-haiku-5-5', calls: 3, input: 62_100, output: 810, cacheRead: 40_000, cacheWrite: 24_050, cacheWrite1h: 18_000,
      long: { input: 60_000, output: 500, cacheRead: 30_000, cacheWrite: 20_000, cacheWrite1h: 15_000 } };
    expect(r.spent).toEqual([SPENT]);
    const passed = await trial(r);
    expect(passed.spent).toEqual([SPENT]);
    // Written, then read by another start of the store from the same file.
    const dir = mkdtempSync(join(tmpdir(), 'hb-practice-1h-')); dirs.push(dir);
    const file = join(dir, 'store.sqlite');
    const first = new Store(new Database(file));
    first.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    first.insertAIProfile({ id: 'p1', ownerId: 'owner-1', name: 'Small key', vendor: 'anthropic', kind: 'api_key', model: 'claude-haiku-5-5', secretRef: 'ai/p1', createdAt: 'now' });
    first.insertAgent({ id: 'a1', ownerId: 'owner-1', name: 'Garden Notes', slug: target.slug, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: target.runtimeRef,
      persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as never);
    const now = Date.now();
    recordPracticeUsage(first, first.getAgent('a1')!, skill.id, passed.status, passed.spent, now - 60_000);
    first.rawDb().close();
    const store = new Store(new Database(file));
    try {
      const [row] = store.practiceUsageFor(['a1']);
      expect(row).toMatchObject({ cacheWrite: 24_050, cacheWrite1h: 18_000, long: SPENT.long });
      // Worked by hand: the short calls at $0.10/$0.50, the long one at $0.50/$2.50; cache reads a tenth of input,
      // writes to the 5-minute cache 1.25× and to the one-hour cache 2×. Every write at 1.25×, the old price, was less.
      const short = ((2_100 + 1.25 * (1_000 + 50) + 2 * 3_000 + 0.1 * 10_000) * 0.1 + 310 * 0.5) / 1e6;
      const long = ((60_000 + 1.25 * 5_000 + 2 * 15_000 + 0.1 * 30_000) * 0.5 + 500 * 2.5) / 1e6;
      expect(row!.usd).toBeCloseTo(short + long, 12);
      expect(priceMix('claude-haiku-5-5', { ...SPENT, cacheWrite1h: undefined, long: { ...SPENT.long, cacheWrite1h: undefined } })!).toBeLessThan(short + long - 1e-6);
      // The same calls in an agent's own reading are priced so (pricing.ts estimateCost, the Usage page's), and its budget counts that.
      expect(estimateCost([{ ...SPENT, tokens: 62_100 + 810 + 40_000 + 24_050 }]).high).toBeCloseTo(short + long, 12);
      const day = row!.day;
      expect(store.costBetween(day, day, ['a1']).get('a1')).toBeCloseTo(short + long, 12);
      // Priced again from what was kept, as the cost badges and the "At API prices" chart price it.
      expect(practiceMixes(store, ['a1'], now - 3_600_000, now).get('a1')!.map((m) => priceMix(m.model, m.mix))).toEqual([expect.closeTo(short + long, 12)]);
      // Its Usage page adds them to the agent's own writes, the one-hour part with them.
      const folded = foldPractice({ totalTokens: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 100, cacheWrite1h: 60 }, practiceSummary(store, 'a1', now));
      expect([folded.cacheWrite, folded.cacheWrite1h]).toEqual([24_150, 18_060]);
      // A row an older release wrote, with no one-hour column, reads as none of its writes there: the 5-minute rate, as it was priced.
      store.rawDb().prepare(`INSERT INTO practice_usage (agent_id, run, model, at, day, skill, status, calls, input, output, cache_read, cache_write, usd, unpriced_tokens)
        VALUES ('a1', 'older', 'claude-haiku-5-5', ?, ?, 'hatchabot-writing', 'completed', 1, 10, 0, 0, 40, 0.000006, 0)`).run(new Date(now - 30_000).toISOString(), day);
      const older = store.practiceUsageFor(['a1']).find((x) => x.run === 'older')!;
      expect(older.cacheWrite1h).toBeUndefined();
      expect(older.long).toBeUndefined();
    } finally { store.rawDb().close(); }
  });
  it('a run that only reported its total keeps the one-hour writes it reported, no more than its writes (HB-1984)', async () => {
    const r = sandbox({ mode: 'runtime-timeout-1h' }).run();
    expect([r.spentFrom, r.spent]).toEqual(['reported', [{ model: 'fixture', calls: 0, input: 30, output: 4, cacheRead: 0, cacheWrite: 900, cacheWrite1h: 600 }]]);
    expect((await trial(r)).spent).toEqual(r.spent);
  });
  // A run of 100 cache writes, 50 of them its long calls'; `h` its one-hour writes, `lh` its long calls' (HB-1984).
  const split = (h: number, lh?: number, longWrites = 50) => ({ model: 'claude-haiku-5-5', calls: 2, input: 10, output: 10, cacheRead: 0, cacheWrite: 100, cacheWrite1h: h,
    long: { input: 5, output: 5, cacheRead: 0, cacheWrite: longWrites, ...(lh === undefined ? {} : { cacheWrite1h: lh }) } });
  it.each([
    ['every one-hour write, half of them the long calls\'', split(100, 50)],
    ['the rest\'s writes all one-hour, the long calls\' some', split(60, 10)],
    ['the long calls\' writes all one-hour, the rest\'s none', split(50, 50)],
  ])('a split of one-hour writes the calls could have made is kept as it is: %s (HB-1984)', async (_, s) => {
    expect((await trial({ status: 'timeout', spent: [s], spentFrom: 'state' })).spent).toEqual([s]);
  });
  it.each([
    ['the run\'s one-hour writes are a whole count', split(10.5, 0)],
    ['the long calls\' one-hour writes are a whole count', split(20, 5.5)],
    ['the long calls\' one-hour writes are no more than their writes', split(50, 40, 10)],
    ['the long calls\' one-hour writes are no more than the run\'s', split(10, 20)],
    ['the rest\'s one-hour writes are no more than the rest\'s writes (all 100 one-hour, the long calls\' none)', split(100, 0, 100)],
    ['the same with no long calls: the run\'s one-hour writes are no more than its writes', { ...split(101), long: undefined }],
  ])('one bound broken alone makes the spend none: %s (HB-1984)', async (_, s) => {
    expect((await trial({ status: 'timeout', spent: [s], spentFrom: 'state' })).spent).toBeUndefined();
  });
  it.each(['db', 'jsonl'] as const)('the agent’s own transcripts (%s) are never taken as the practice’s: a conversation of its own that quotes its codes stays its own (review P2)', (own) => {
    const s = sandbox({ mode: 'spend-own-quotes', own });
    const r = s.run();
    expect(r.spentFrom).toBe('state');
    expect(byModel(r.spent)).toEqual(TRANSCRIPT);
    // That conversation's call is the agent's own, counted by the sampler, once.
    expect(s.sampler()['claude-opus-4-8']).toMatchObject({ calls: 3, input: 5_000 + 777 + 9_999 });
  });
  it('its folder holding only its prompt, a timed-out run: what it reported, and a call of the agent’s own meanwhile stays the agent’s (review P1)', () => {
    const s = sandbox({ mode: 'prompt-then-timeout', own: 'db' });
    expect(s.run()).toEqual({ status: 'timeout', spentFrom: 'reported',
      spent: [{ model: 'fixture', calls: 0, input: 150, output: 50, cacheRead: 0, cacheWrite: 0 }] });
    expect(s.sampler()['claude-opus-4-8']).toMatchObject({ calls: 2, input: 5_777 });
  });
  it('its transcript where 2026.9.8 keeps it is read first, however many other files its folder holds', () => {
    const r = sandbox({ mode: 'spend-crowded' }).run();
    expect(r.spentFrom).toBe('state');
    expect(byModel(r.spent)).toEqual(TRANSCRIPT);
  });
  it('a run cut off at its limit: what its transcript holds by then, from a database it left open', () => {
    const s = sandbox({ mode: 'spend-killed', expiresAt: Date.now() + 8000 });
    const r = s.run();
    expect(r.status).toBe('timeout');
    expect(r.spentFrom).toBe('state');
    expect(byModel(r.spent)).toEqual(TRANSCRIPT);
    expect(existsSync(JSON.parse(readFileSync(s.capture, 'utf8')).workspace)).toBe(false);
  });
  it('a run cut off at its limit is stopped early enough that what it spent is read before the host gives up (expiresAt + 2 s)', () => {
    const expiresAt = Date.now() + 9000;
    const r = sandbox({ mode: 'spend-killed', expiresAt }).run();
    // Stopped 6 s before, 1.5 s for the kill, then the read: done 4 s or more before its deadline.
    expect(Date.now()).toBeLessThanOrEqual(expiresAt - 4000);
    expect([r.status, r.spentFrom]).toEqual(['timeout', 'state']);
  });
  it('its folder holding no call, a timed-out run: what it reported, its four parts only, under the model’s name as transcripts give it', () => {
    expect(sandbox({ mode: 'runtime-timeout-usage', own: 'db' }).run()).toEqual({ status: 'timeout', spentFrom: 'reported',
      spent: [{ model: 'fixture', calls: 0, input: 30, output: 4, cacheRead: 0, cacheWrite: 0 }] });
  });
  it('a call its transcript names no model for: under the run’s model, as transcripts name it', () => {
    const r = sandbox({ mode: 'spend-unnamed' }).run();
    expect([r.spentFrom, r.spent]).toEqual(['state', [{ model: 'fixture', calls: 1, input: 20, output: 5, cacheRead: 0, cacheWrite: 0 }]]);
  });
  it('its folder holding no call, a finished run: what it reported', () => {
    const r = sandbox().run();
    expect(r.spentFrom).toBe('reported');
    expect(r.spent).toEqual([{ model: 'fixture', calls: 0, input: 100, output: 40, cacheRead: 0, cacheWrite: 0 }]);
  });
  it('the calls its source refused, by model, each once, an error that was no rate limit not among them (HB-1497)', () => {
    const r = sandbox({ mode: 'spend-refused' }).run();
    expect(r.spentFrom).toBe('state');
    // Was: the refusals nowhere, a model whose every call was refused left out.
    expect(byModel(r.spent)).toEqual([
      { model: 'claude-haiku-4-5', calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, refused: 1 },
      { model: 'claude-opus-4-8', calls: 1, input: 100, output: 40, cacheRead: 2000, cacheWrite: 300, refused: 2 },
    ]);
  });
  it('nothing for a run that never called the model', () => {
    expect(sandbox({ version: '2026.8.1' }).run()).toEqual({ status: 'unsupported', openclaw: '2026.8.1' });
  });
  it('the provider boundary passes it on whatever the run came to, with where it came from, and drops a malformed one', async () => {
    const spent = [{ model: 'anthropic/claude-opus-4-8', calls: 1, input: 5, output: 2, cacheRead: 0, cacheWrite: 0 }];
    const timeout = await trial({ status: 'timeout', spent, spentFrom: 'reported' });
    // What a run only reported says no call count: one it claims is not kept (HB-2015).
    expect(timeout).toMatchObject({ status: 'timeout', spent: [{ ...spent[0], calls: 0 }], spentFrom: 'reported' });
    const lost = await trial({ status: 'completed', spent, spentFrom: 'state' });
    expect(lost).toMatchObject({ status: 'unavailable', spent, spentFrom: 'state' });
    // Its refused calls pass on as counted (HB-1497).
    expect((await trial({ status: 'timeout', spent: [{ ...spent[0], refused: 4 }], spentFrom: 'state' })).spent).toEqual([{ ...spent[0], refused: 4 }]);
    for (const bad of [[{ ...spent[0], input: -1 }], [{ ...spent[0], model: 'a b' }], [{ ...spent[0], calls: 1.5 }], [{ ...spent[0], refused: -1 }], [{ ...spent[0], refused: 0.5 }], Array(21).fill(spent[0]), 'many'])
      expect((await trial({ status: 'timeout', spent: bad, spentFrom: 'state' })).spent).toBeUndefined();
    // Not saying where it came from, it is not known whether the sampler counts it: none.
    expect((await trial({ status: 'timeout', spent })).spent).toBeUndefined();
    expect((await trial({ status: 'timeout', spent, spentFrom: 'elsewhere' })).spent).toBeUndefined();
    // The agent's own transcripts are no place it comes from any more.
    expect((await trial({ status: 'timeout', spent, spentFrom: 'store' })).spent).toBeUndefined();
  });
});

describe('provider boundary and safe result projection', () => {
  it('takes only a release that Practice can identify in the CLI output', () => {
    for (const [release, accepted] of [
      ['2026.8.0-1', true], ['2026.9.8-rc.2', true], ['v2026.9.8', false],
      ['nightly', false], ['2026.8', false], ['2026.123.1', false],
    ] as const) {
      const script = () => skillTrialScript(target, skill, Date.now() + 75_000, { release });
      if (accepted) expect(script).not.toThrow();
      else expect(script).toThrow(/OpenClaw release/);
    }
  });

  it("says Practice was refused for the agent's OpenClaw release, by name, and only a release's shape is put in words (HB-1253)", async () => {
    const said = async (value: unknown) => (await trial(value)).message;
    const plain = 'This runtime or model harness does not support the isolated practice check.';
    expect(await said({ status: 'unsupported', openclaw: '2026.10.1' })).toBe(practiceReleaseWords('2026.10.1'));
    expect(practiceReleaseWords('2026.10.1')).toBe(`Practice runs only on OpenClaw ${PRACTICE_OPENCLAW} so far, and this agent runs OpenClaw 2026.10.1: nothing was run or spent. A later Hatchabot release adds that version once it has been checked.`);
    for (const openclaw of [undefined, 'private words', '2026.10.1; rm', PRACTICE_OPENCLAW, 2026]) expect(await said({ status: 'unsupported', openclaw }), String(openclaw)).toBe(plain);
    // Only an unsupported answer is worded so.
    expect(await said({ status: 'timeout', openclaw: '2026.10.1' })).not.toContain('2026.10.1');
  });
  // Review of HB-1253: an older release was told a later Hatchabot release adds it. Its way out is a rebuild,
  // onto an image that has the release: the Fleet default may not, after a rollback, and the place
  // to pick one is named as the agent's sheet names it (its Advanced tab, the Runtime row, Image).
  it('an older OpenClaw release is told to rebuild onto an image with the one Practice runs on, and where to pick it; only a newer one waits for a later Hatchabot release', async () => {
    const said = async (openclaw: string) => (await trial({ status: 'unsupported', openclaw })).message;
    const older = (v: string) => `Practice runs only on OpenClaw ${PRACTICE_OPENCLAW} so far, and this agent runs OpenClaw ${v}, an older one: nothing was run or spent. `
      + `Rebuild it onto an image with OpenClaw ${PRACTICE_OPENCLAW} (its memory, files and members are kept), then try again: in its Advanced tab, under Runtime, `
      + `pick an Image with ${PRACTICE_OPENCLAW} (the list names each image's OpenClaw; Fleet default has ${PRACTICE_OPENCLAW} unless the fleet was moved to another) `
      + 'and press Pin & rebuild, or Rebuild when that one is picked already.';
    const newer = (v: string) => `Practice runs only on OpenClaw ${PRACTICE_OPENCLAW} so far, and this agent runs OpenClaw ${v}: nothing was run or spent. A later Hatchabot release adds that version once it has been checked.`;
    for (const v of ['2026.8.1', '2026.9.6', '2025.12.30', '2026.9.8-beta.2', '2026.7.1-2', '2026.9.7-3']) expect(await said(v), v).toBe(older(v));
    // By number, not as text: 2026.9.10 and 2026.10.1 come after 2026.9.8. A
    // number after the dash is a later build of a release, as OpenClaw names
    // its builds ("OpenClaw 2026.7.1-2"), not one before it: a word is (review).
    for (const v of ['2026.9.10', '2026.10.1', '2027.1.1', '2026.9.9-beta.1', '2026.9.8-2', '2026.9.8-1']) expect(await said(v), v).toBe(newer(v));
  });
  it('uses a bounded sensitive script and fixed metadata, never trusting runtime messages or extra fields', async () => {
    const execShell = vi.fn(async () => response({ status: 'completed', output: 'Sample draft.', evidence: { skillRead: true, fixtureRead: true, toolCalls: 2, codeMode: true, path: 'private' }, usage: { input: 5, output: -1, total: 8, costUsd: 0.001, credential: 'private' }, message: 'private' }));
    const r = await runSkillTrial({ execShell }, target, skill);
    expect(execShell).toHaveBeenCalledWith(target.runtimeRef, expect.stringContaining('node -e '), { timeoutMs: 85000, secret: true });
    expect(r.status).toBe('completed');
    expect(r.usage).toEqual({ input: 5, total: 8, costUsd: 0.001 });
    expect(JSON.stringify(r)).not.toContain('private');
    expect(r.limits).toEqual({ timeoutSeconds: 60, maxOutputTokensPerResponse: 512 });
  });
  it.each([
    null, {}, { status: '__proto__' }, { status: 'completed' },
    { status: 'completed', output: 'draft', evidence: { skillRead: false, fixtureRead: true, toolCalls: 2, codeMode: true } },
    { status: 'completed', output: 'draft', evidence: { skillRead: true, fixtureRead: true, toolCalls: 0, codeMode: true } },
    { status: 'completed', output: 'draft', evidence: { skillRead: true, fixtureRead: true, toolCalls: 1, codeMode: 'yes' } },
  ])('treats malformed or contradictory output as unknown: %j', async (value) => {
    const r = await trial(value);
    expect(r.status).toBe('unavailable'); expect(r.output).toBeUndefined();
    expect(r.reason).toBe('answer_unreadable');
  });
  // HB-1596: the step that failed reaches the answer as one of the fixed words only.
  it('passes on the step that failed, drops a reason that is not one of its words, and says a model the run does not know in its own words', async () => {
    const said = async (value: unknown) => trial(value);
    expect(await said({ status: 'unavailable', reason: 'run_failed' })).toMatchObject({ status: 'unavailable', reason: 'run_failed', message: 'Practice could not finish. Check the running agent and its AI source, then try again.' });
    const unknown = await said({ status: 'unavailable', reason: 'model_unknown' });
    expect(unknown.reason).toBe('model_unknown');
    expect(unknown.message).toContain("does not know this agent's model");
    expect((await said({ status: 'unavailable', reason: 'release_unread' })).message).toMatch(/^Practice did not start: .* within 20 seconds.* Nothing was run or spent\./);
    expect((await said({ status: 'unavailable', reason: 'private words' })).reason).toBeUndefined();
    expect((await said({ status: 'timeout', reason: 'run_failed' })).reason).toBeUndefined();
  });
  it('reports a transport timeout separately without returning partial output', async () => {
    vi.useFakeTimers();
    const run = trial({}, { timedOut: true, stdout: 'private' });
    await vi.advanceTimersByTimeAsync(77_000);
    expect((await run).status).toBe('timeout');
  });
  it('holds uncertain transport failure through the remote deadline before sanitizing it', async () => {
    vi.useFakeTimers(); let settled = false;
    const run = runSkillTrial({ execShell: async () => { throw Error('private'); } }, target, skill).then((r) => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(76_999); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1); expect(await run).toMatchObject({ status: 'unavailable', reason: 'exec_lost' });
  });
  it.each([1, 125, 255])('holds exec transport exit %s through the remote deadline even without failure flags', async (code) => {
    vi.useFakeTimers(); let settled = false;
    const run = trial({}, { code, stdout: '', stderr: 'exec transport closed' })
      .then((result) => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(76_999); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1); expect(await run).toMatchObject({ status: 'unavailable', reason: 'exec_failed' });
    expect(vi.getTimerCount()).toBe(0);
  });
  it('bounds an unresponsive provider and observes a reply that arrives after the deadline', async () => {
    vi.useFakeTimers(); let release!: (r: ExecResult) => void, settled = false;
    const run = runSkillTrial({ execShell: () => new Promise((resolve) => { release = resolve; }) }, target, skill).then((r) => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(76_999); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1); expect((await run).status).toBe('timeout');
    release(response({ status: 'unavailable' })); await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('sanitizes oversized output', async () => {
    expect((await trial({}, { stdout: 'x'.repeat(129 * 1024) })).status).toBe('unavailable');
  });
});
