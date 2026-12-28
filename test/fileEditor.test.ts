/**
 * Personality → the file editor (HB-2111): a Save replaces the file that was opened, not one written
 * since. An agent writes to its own MEMORY.md while its owner has it open; the owner's Save put the
 * older text back, corrected, and the agent's new note was gone with "MEMORY.md saved".
 * The page's own code (web/app/connections.js, sheetstate.js) against the app's own routes, whose
 * scripts run for real in a folder standing in for the agent's home. Made-up agent and notes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { AGENT_HOME } from '../src/orchestrator/files/agentFiles.js';
import { pageLatest } from './helpers/pageMarkup.js';
import { onShell } from './helpers/modelCommands.js';
import { fixtureShell, putPath } from './helpers/scriptEnv.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';
import { readPageScripts } from '../scripts/page-source.mjs';

const js = readPageScripts(new URL('../web/index.html', import.meta.url).pathname).map((s) => s.code).join('\n');
const pick = (re: RegExp, what: string) => { const m = re.exec(js); if (!m) throw new Error(`no ${what} in the page`); return m[0]; };
const fn = (name: string) => pick(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?^\\}`, 'm'), name);
const decl = (name: string) => pick(new RegExp(`^const ${name} = [\\s\\S]*?;$`, 'm'), name).replace(/^const /, 'var ');

let dir = '';
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });

/** A running agent whose files are real ones in a temp folder, and its Personality tab's file editor in a page. */
async function editorOn(memory: string | null) {
  /**
   * `yes`: to the page's questions. The next save's answer: `lost` on its way to the page, or `late` from the agent's
   * machine, which made the write. `asleep`: its files cannot be read.
   */
  const answers = { yes: false, lost: false, late: false, asleep: false };
  const w = await makeWorld();
  const id = await seedRunningAgent(w);
  const { slug, name } = w.store.getAgent(id)!;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'hb-file-editor-')));
  const ws = join(dir, 'home', '.openclaw', 'agents', slug, 'agent');
  mkdirSync(ws, { recursive: true });
  const shell = fixtureShell(dir, ['bash', 'node', 'head', 'cat', 'base64', 'sha256sum', 'wc', 'mv', 'rm', 'ln', 'od', 'tr', 'realpath', 'cut', 'mkdir', 'chmod', 'stat', 'cp']);
  const run = (script: string) => {
    const r = spawnSync('bash', ['-c', putPath(script, AGENT_HOME, join(dir, 'home'))], { ...shell, encoding: 'utf8' });
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
  const original = w.provider.execShell.bind(w.provider);
  onShell(w.provider, async (ref, script, opts) => {
    if (!script.includes(AGENT_HOME)) return original(ref, script, opts);
    const r = run(script);
    if (!answers.late || !script.includes('mv -fT')) return r;
    answers.late = false;
    return { code: 124, stdout: '', stderr: '', timedOut: true }; // it ran, and nobody waited for its answer
  });
  const file = join(ws, 'MEMORY.md');
  writeFileSync(join(ws, 'SOUL.md'), 'A calm helper.\n');
  writeFileSync(join(ws, 'AGENTS.md'), '# How it works\n');
  if (memory !== null) writeFileSync(file, memory);

  const said: string[] = [], nodes = new Map<string, any>();
  const $ = (el: string) => { if (!nodes.has(el)) nodes.set(el, { value: '', textContent: '', disabled: false, open: true }); return nodes.get(el); };
  const c: any = vm.createContext({
    $, console, Promise, Map, WeakMap, Error, AbortController, DOMException, latest: pageLatest(), toast: (t: string) => said.push(t),
    agents: [{ id, name }], v2AgentId: id, editReverting: new Map(), EDIT_REVERTING: '', v2SheetBaseline: () => {}, v2SheetSaving: () => () => {},
    askConfirm: async (text: string) => { said.push(text); return answers.yes; },
    api: async (url: string, o: { method?: string; body?: object } = {}) => {
      if (answers.asleep && !o.method) throw new Error("Couldn't read MEMORY.md.");
      const r = await w.f.inject({ method: (o.method ?? 'GET') as 'GET', url, headers: as(), ...(o.body ? { payload: o.body } : {}) });
      if (o.method === 'PUT' && answers.lost) { answers.lost = false; throw new Error('Could not reach Hatchabot.'); }
      if (r.statusCode >= 400) throw Object.assign(new Error(r.json().error), { status: r.statusCode, code: r.json().code });
      return r.json();
    },
  });
  for (const n of ['agentPrefix', 'forAgent', 'sheetSave', 'sheetRead', 'sheetFill', 'sheetPress', 'sheetButton', 'loadEditFile', 'saveEditFile', 'openNewerFile']) vm.runInContext(fn(n), c);
  for (const n of ['MODEL_WAITS_ON_SOURCE', 'SHEET_BUTTONS', 'SHEET_HINTS']) vm.runInContext(decl(n), c);
  vm.runInContext(pick(/^class AgentSheetSession \{[\s\S]*?^\}/m, 'AgentSheetSession'), c);
  c.root = { querySelector: (s: string) => $(s.slice(1)), closest: () => $('v2AgentDlg'), remove() {} };
  c.agentId = id;
  vm.runInContext('var sheetSession = new AgentSheetSession(agentId, root)', c);
  const open = async (name = 'MEMORY.md') => { $('editFile').value = name; await c.loadEditFile(); };
  const type = (text: string) => { $('editContent').value = text; };
  return { w, id, ws, c, $, said, answers, file, open, type, onDisk: () => readFileSync(file, 'utf8') };
}

const BEFORE = '# Memory\n- Soccer practice is on Tuesday at 5.\n- The dentist is Dr. Example.\n';
/** What the agent writes down itself, in a chat, after its owner opened the file. */
const NOTE = '- Grandma is allergic to walnuts (told on Sunday).\n';

const CORRECTED = BEFORE.replace('Tuesday', 'Thursday');

describe('the file editor, when the agent wrote to the file after it was opened', () => {
  /** MEMORY.md open in the editor, the agent's note written since, the owner's correction typed, and Save pressed. */
  async function savedOverANote() {
    const e = await editorOn(BEFORE);
    await e.open();
    expect(e.$('editContent').value).toBe(BEFORE);
    appendFileSync(e.file, NOTE); // the agent, in a chat with someone of the family
    e.type(CORRECTED);
    await e.c.saveEditFile();
    return e;
  }

  it("a Save keeps the agent's note: nothing is saved, what was typed stays, and the two ways on are offered", async () => {
    const e = await savedOverANote();
    expect(e.onDisk(), `the page said: ${JSON.stringify(e.said)}`).toBe(BEFORE + NOTE);
    expect(e.said).toEqual([]);
    expect(e.$('editChangedRow').hidden).toBe(false);
    expect(e.$('editChangedText').textContent).toMatch(/^MEMORY\.md changed after you opened it.*nothing was saved\. What you typed is still here\.$/);
    expect(e.$('editContent').value).toBe(CORRECTED);
    expect(e.$('editSaveBtn').disabled).toBe(false);
    // Pressed again, no different: only the offer puts the older text over the note.
    await e.c.saveEditFile();
    expect(e.onDisk()).toBe(BEFORE + NOTE);
    expect(e.$('editChangedRow').hidden).toBe(false);
  });

  it('"Save over it" does, with the newer text kept in a snapshot first', async () => {
    const e = await savedOverANote();
    await e.c.saveEditFile(true);
    expect(e.onDisk()).toBe(CORRECTED);
    expect(e.said).toEqual(['MEMORY.md saved']);
    expect(e.$('editChangedRow').hidden).toBe(true);
    const kept = e.w.store.listSnapshots(e.id).map((s) => e.w.store.getSnapshot(e.id, s.id)!.files['MEMORY.md']);
    expect(kept).toContain(BEFORE + NOTE);
    // And the next Save is over that one.
    e.type(CORRECTED + '- The school play is in May.\n');
    await e.c.saveEditFile();
    expect(e.onDisk()).toBe(CORRECTED + '- The school play is in May.\n');
  });

  it('"Open the newer one" asks before what was typed is lost, then opens it, and a Save goes on from there', async () => {
    const e = await savedOverANote();
    await e.c.openNewerFile();
    expect(e.said).toEqual(['Your changes to MEMORY.md are not saved. Open the newer one and lose them?']);
    expect(e.$('editContent').value).toBe(CORRECTED);
    e.answers.yes = true;
    await e.c.openNewerFile();
    expect(e.$('editContent').value).toBe(BEFORE + NOTE);
    expect(e.$('editChangedRow').hidden).toBe(true);
    e.type(CORRECTED + NOTE);
    await e.c.saveEditFile();
    expect(e.onDisk()).toBe(CORRECTED + NOTE);
  });

  it('"Open the newer one" when it cannot be read just now keeps what was typed, and both ways on', async () => {
    const e = await savedOverANote();
    Object.assign(e.answers, { yes: true, asleep: true });
    await e.c.openNewerFile();
    expect(e.$('editErr').textContent).toBe("Couldn't read MEMORY.md.");
    expect(e.$('editContent').value).toBe(CORRECTED);
    expect([e.$('editChangedRow').hidden, e.$('editSaveBtn').disabled]).toEqual([false, false]);
    // Still typed over the file as it was: a Save is refused as before, and each way on works.
    await e.c.saveEditFile();
    expect(e.onDisk()).toBe(BEFORE + NOTE);
    expect(e.$('editErr').textContent).toBe(''); // said beside the refusal, it looked like its cause
    e.answers.asleep = false;
    await e.c.openNewerFile();
    expect(e.$('editContent').value).toBe(BEFORE + NOTE);
    expect([e.$('editChangedRow').hidden, e.$('editSaveBtn').disabled]).toEqual([true, false]);
  });

  it('a file that was not there when it was opened, and is now, has changed', async () => {
    const e = await editorOn(null);
    await e.open();
    expect(e.$('editContent').value).toBe('');
    writeFileSync(e.file, NOTE);
    e.type(BEFORE);
    await e.c.saveEditFile();
    expect(e.onDisk()).toBe(NOTE);
    expect(e.$('editChangedRow').hidden).toBe(false);
  });

  it('so has one that is gone', async () => {
    const e = await editorOn(BEFORE);
    await e.open();
    rmSync(e.file);
    e.type(CORRECTED);
    await e.c.saveEditFile();
    expect(existsSync(e.file)).toBe(false);
    expect(e.$('editChangedRow').hidden).toBe(false);
  });

  it("SOUL.md the same, and what Hatchabot keeps of its text for the setup values stays the file's", async () => {
    const e = await editorOn(BEFORE);
    const soul = join(e.ws, 'SOUL.md');
    e.w.store.setAgentParamFile(e.id, 'soul', 'A calm helper for {{town}}.\n');
    await e.open('SOUL.md');
    writeFileSync(soul, 'A calm helper who likes gardens.\n');
    e.type('A loud helper.\n');
    await e.c.saveEditFile();
    expect(readFileSync(soul, 'utf8')).toBe('A calm helper who likes gardens.\n');
    expect(e.w.store.getAgent(e.id)!.paramFiles!.soul).toBe('A calm helper for {{town}}.\n');
  });
});

describe('the file editor, when nobody else wrote to the file', () => {
  it('saves, and saves again without opening it again', async () => {
    const e = await editorOn(BEFORE);
    await e.open();
    for (const text of [CORRECTED, CORRECTED + NOTE, '']) {
      e.type(text);
      await e.c.saveEditFile();
      expect(e.onDisk()).toBe(text);
    }
    expect(e.said).toEqual(Array(3).fill('MEMORY.md saved'));
    expect(e.$('editChangedRow').hidden).toBe(true);
  });

  it('makes the file where there was none', async () => {
    const e = await editorOn(null);
    await e.open();
    e.type(BEFORE);
    await e.c.saveEditFile();
    expect(e.onDisk()).toBe(BEFORE);
    e.type(CORRECTED);
    await e.c.saveEditFile();
    expect(e.onDisk()).toBe(CORRECTED);
  });

  it('a Save pressed again because its answer was lost on the way is saved, not "changed"', async () => {
    const e = await editorOn(BEFORE);
    await e.open();
    e.type(CORRECTED);
    e.answers.lost = true;
    await e.c.saveEditFile();
    expect(e.$('editErr').textContent).toBe('Could not reach Hatchabot.');
    await e.c.saveEditFile();
    expect(e.onDisk()).toBe(CORRECTED);
    expect(e.said).toEqual(['MEMORY.md saved']);
    expect(e.$('editChangedRow').hidden).toBe(true);
  });

  it("a Save pressed again because the agent's machine did not answer in time is the text the setup values go by too", async () => {
    const e = await editorOn(BEFORE);
    e.w.store.setAgentParamFile(e.id, 'soul', 'A calm helper for {{town}}.\n');
    await e.open('SOUL.md');
    e.type('A loud helper.\n');
    e.answers.late = true;
    await e.c.saveEditFile();
    expect(e.$('editErr').textContent).toBe('Write failed');
    await e.c.saveEditFile();
    expect(e.said).toEqual(['SOUL.md saved']);
    expect(readFileSync(join(e.ws, 'SOUL.md'), 'utf8')).toBe('A loud helper.\n');
    expect(e.w.store.getAgent(e.id)!.paramFiles!.soul).toBe('A loud helper.\n'); // what the next Apply values fills in
  });

  it('a file with a broken character in it (the text shown is not its bytes) is still the one that was opened', async () => {
    const e = await editorOn(null);
    writeFileSync(e.file, Buffer.concat([Buffer.from('Caf'), Buffer.from([0xc3]), Buffer.from('\n')]));
    await e.open();
    expect(e.$('editContent').value).toBe('Caf\ufffd\n');
    e.type('Café\n');
    await e.c.saveEditFile();
    expect(e.onDisk()).toBe('Café\n');
  });
});

describe('PUT /v1/agents/:id/files/:name', () => {
  const put = (e: Awaited<ReturnType<typeof editorOn>>, payload: object) =>
    e.w.f.inject({ method: 'PUT', url: `/v1/agents/${e.id}/files/MEMORY.md`, headers: as(), payload });

  it('with no revision (the Hatchabot agent, a page from before it) replaces the file whatever it is now', async () => {
    const e = await editorOn(BEFORE);
    appendFileSync(e.file, NOTE);
    expect((await put(e, { content: CORRECTED })).statusCode).toBe(200);
    expect(e.onDisk()).toBe(CORRECTED);
  });

  it('refuses a revision that is not one, which would reach a shell', async () => {
    const e = await editorOn(BEFORE);
    for (const expectedRevision of ['', 'x', '$(id)', 'A'.repeat(64), 'a'.repeat(65), 7, {}]) {
      expect((await put(e, { content: CORRECTED, expectedRevision })).statusCode, JSON.stringify(expectedRevision)).toBe(400);
    }
    expect(e.onDisk()).toBe(BEFORE);
  });
});
