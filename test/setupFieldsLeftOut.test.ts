/**
 * A setup field's {{key}} left out of a text by an edit in the app (HB-2110). The file editor shows SOUL.md
 * with its setup values filled in (the town the family shops in), so a Save makes that the text every later
 * Apply values, push and new child is made from, with no {{town}} in it. Apply values then said a new town was
 * applied, and the file kept the old one; Push to children put the master's town in place of each child's own;
 * a new child got the master's, not the one it was asked for. Now each says so, and none of them loses a
 * child's own value.
 * The page's own code (web/app/values.js, connections.js, templates.js, panels.js) against the app's own routes,
 * whose scripts run for real in a folder standing in for the agent's home. Made-up agent and towns.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { busyDone } from '../src/orchestrator/coordination/busy.js';
import { AGENT_HOME } from '../src/orchestrator/files/agentFiles.js';
import { pageLatest, pageMarkup } from './helpers/pageMarkup.js';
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

const TOWN = { key: 'town', label: 'The town you shop in', required: false, type: 'text', target: 'soul' };
const TONE = { key: 'tone', label: 'How it writes', required: false, type: 'text', target: 'agents' };
const SOUL = 'You help the family plan its meals.\nThey do their shopping in {{town}}.\n';

/** A running agent with a setup field, its files real ones in a temp folder, and its Personality tab in a page. */
async function personalityOn({ soul = SOUL, agents = '# How it works\n', fields = [TOWN] as object[] } = {}) {
  const w = await makeWorld();
  const id = await seedRunningAgent(w);
  const { slug } = w.store.getAgent(id)!;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'hb-setup-fields-')));
  const workspace = (of: string) => join(dir, 'home', '.openclaw', 'agents', of, 'agent');
  const ws = workspace(slug);
  mkdirSync(ws, { recursive: true });
  const shell = fixtureShell(dir, ['bash', 'node', 'head', 'cat', 'base64', 'sha256sum', 'wc', 'mv', 'rm', 'ln', 'od', 'tr', 'realpath', 'cut', 'mkdir', 'chmod', 'stat', 'cp']);
  const run = (script: string, input?: Buffer) => {
    const r = spawnSync('bash', ['-c', putPath(script, AGENT_HOME, join(dir, 'home'))], { ...shell, input, encoding: 'utf8' });
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
  const original = w.provider.execShell.bind(w.provider);
  onShell(w.provider, async (ref, script, opts) => script.includes(AGENT_HOME) ? run(script) : original(ref, script, opts));
  w.provider.writeToVolume = async (_ref, argv, input) => run(argv[2]!, input);
  writeFileSync(join(ws, 'SOUL.md'), soul);
  writeFileSync(join(ws, 'AGENTS.md'), agents);
  writeFileSync(join(ws, 'MEMORY.md'), '# Memory\n');

  const said: string[] = [], nodes = new Map<string, any>();
  const $ = (el: string) => { if (!nodes.has(el)) nodes.set(el, { value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, open: true }); return nodes.get(el); };
  const send = async (url: string, o: { method?: string; body?: object } = {}) => {
    const r = await w.f.inject({ method: (o.method ?? 'GET') as 'GET', url, headers: as(), ...(o.body ? { payload: o.body } : {}) });
    if (r.statusCode >= 400) throw Object.assign(new Error(r.json().error), { status: r.statusCode, code: r.json().code });
    return r.json();
  };
  const c: any = vm.createContext({
    ...pageMarkup(), $, console, Promise, Map, WeakMap, Error, AbortController, DOMException, latest: pageLatest(), toast: (t: string) => said.push(t),
    agents: [], v2AgentId: id, editReverting: new Map(), EDIT_REVERTING: '', v2SheetBaseline: () => {}, v2SheetSaving: () => () => {},
    askConfirm: async (text: string) => { said.push(text); return true; }, api: send,
    refresh: async () => { c.agents = await Promise.all(w.store.listAgents(w.owner).map((a) => send(`/v1/agents/${a.id}`))); },
  });
  for (const n of ['agentPrefix', 'forAgent', 'sheetSave', 'sheetRead', 'sheetFill', 'sheetPress', 'sheetButton', 'loadEditFile', 'saveEditFile',
    'choiceStart', 'paramYes', 'renderSetupValues', 'collectSetupValues', 'saveSetupValues', 'pushDefinition', 'deriveChild', 'saveDescription', 'resolveProposal']) vm.runInContext(fn(n), c);
  for (const n of ['MODEL_WAITS_ON_SOURCE', 'SHEET_BUTTONS', 'SHEET_HINTS']) vm.runInContext(decl(n), c);
  vm.runInContext(pick(/^const pushedTo = [\s\S]*?^\};/m, 'pushedTo'), c);
  vm.runInContext(pick(/^class AgentSheetSession \{[\s\S]*?^\}/m, 'AgentSheetSession'), c);
  c.root = { querySelector: (s: string) => $(s.slice(1)), closest: () => $('v2AgentDlg'), remove() {} };
  c.agentId = id;
  vm.runInContext('var sheetSession = new AgentSheetSession(agentId, root)', c);
  /** "Save fields": the setup fields the agent has from now on. */
  const declare = async (parameters: object[]) => { await send(`/v1/agents/${id}`, { method: 'PATCH', body: { parameters } }); await c.refresh(); };
  await declare(fields);
  const file = (name: string, of = slug) => readFileSync(join(workspace(of), name), 'utf8');
  /** A child just made: up and running, its files the ones it was made with. */
  const runChild = async (child: { id: string; slug: string }) => {
    await new Promise((r) => setTimeout(r, 30)); // its setup in the background, which this world's channel refuses
    const { runtimeRef } = await w.provider.provision({ agentId: child.id, slug: child.slug, workspace: { files: {}, configPatch: { agentId: child.slug, authMode: 'api-key' } }, env: {} });
    w.store.setAgentRuntimeRef(child.id, runtimeRef);
    await w.provider.start(runtimeRef);
    if (w.store.getAgent(child.id)!.state === 'FAILED') w.store.setAgentState(child.id, 'PROVISIONING');
    if (w.store.getAgent(child.id)!.state !== 'RUNNING') w.store.setAgentState(child.id, 'RUNNING');
    mkdirSync(workspace(child.slug), { recursive: true });
    for (const [name, text] of Object.entries(w.store.getAgentSeed(child.id))) if (name.endsWith('.md')) writeFileSync(join(workspace(child.slug), name), String(text));
    await c.refresh();
  };
  const row = () => c.agents.find((a: any) => a.id === id);
  return {
    w, id, c, $, said, send, declare, soul: () => file('SOUL.md'), agentsMd: () => file('AGENTS.md'), form: () => String($('setupValuesList').innerHTML),
    /** Setup values: these typed in the form, and Apply values pressed. What the page said, in a toast or under the form. */
    async apply(values: Record<string, string>) {
      c.renderSetupValues(row());
      for (const [key, value] of Object.entries(values)) $(`spv-${key}`).value = value;
      $('editErr').textContent = '';
      const n = said.length;
      await c.saveSetupValues();
      return said.length > n ? said.at(-1)! : String($('editErr').textContent);
    },
    /** The file editor: a file opened, changed as `edit` does, and Save file pressed. What the page said. */
    editSoul(edit: (shown: string) => string) { return this.edit('SOUL.md', edit); },
    async edit(name: string, edit: (shown: string) => string) {
      $('editFile').value = name;
      await c.loadEditFile();
      $('editContent').value = edit($('editContent').value);
      await c.saveEditFile();
      return said.at(-1)!;
    },
    /** New child, pressed on this agent, its town typed. */
    async childIn(town: string, name = 'Second kitchen') {
      c.askText = async () => name;
      c.collectParamValues = async () => ({ town });
      const had = new Set(w.store.listAgents(w.owner).map((a) => a.id));
      await c.deriveChild(id, 'Kitchen');
      const made = w.store.listAgents(w.owner).find((a) => !had.has(a.id));
      if (!made) return undefined;
      await runChild(made);
      return { id: made.id, soul: () => file('SOUL.md', made.slug), agentsMd: () => file('AGENTS.md', made.slug) };
    },
    /** Push to children, pressed on this agent and answered Push, once the children's own notes are written after the last one. What the page said. */
    push: async () => {
      for (const kid of w.store.listAgents(w.owner)) if (kid.parentAgentId === id) await busyDone(kid.id);
      await c.pushDefinition(id, 'Kitchen');
      return said.at(-1)!;
    },
  };
}

const ADDED = 'Keep it cheap and quick.\n';
const APPLIED = 'Values applied — SOUL/AGENTS re-rendered (snapshot taken first).';

describe('SOUL.md edited in the app, where its setup value is shown', () => {
  it('the save names the field left out and the way to keep it, which works', async () => {
    const p = await personalityOn();
    expect(await p.apply({ town: 'Springfield' })).toBe(APPLIED);
    expect(await p.editSoul((shown) => {
      expect(shown).toContain('They do their shopping in Springfield.'); // no sign of a field
      return shown + ADDED;
    })).toBe('SOUL.md saved, but ⚠ SOUL.md no longer uses the setup field {{town}} (The town you shop in): a new value for it will not reach that text. ' +
      'To keep it, put {{town}} back where its value stands, save, then press Apply values.');
    expect(await p.editSoul((shown) => shown.replace('Springfield', '{{town}}'))).toBe('SOUL.md saved');
    expect(await p.apply({ town: 'Shelbyville' })).toBe(APPLIED);
    expect(p.soul()).toBe(SOUL.replace('{{town}}', 'Shelbyville') + ADDED);
  });

  it('says nothing of a field the edit kept, of one of another file, or of an agent with no field', async () => {
    const p = await personalityOn({ agents: 'Write in a {{tone}} tone.\n', fields: [TOWN, TONE] });
    await p.apply({ town: 'Springfield', tone: 'warm' });
    await p.editSoul((shown) => shown.replace('Springfield', '{{town}}'));
    expect(await p.editSoul((shown) => { expect(shown).toContain('{{town}}'); return shown + ADDED; })).toBe('SOUL.md saved');
    await p.declare([]);
    expect(await p.editSoul(() => 'You help with meals.\n')).toBe('SOUL.md saved');
  });

  it('Apply values changes nothing and says why, where no text has a field left', async () => {
    const p = await personalityOn();
    await p.apply({ town: 'Springfield' });
    await p.editSoul((shown) => shown + ADDED);
    expect(await p.apply({ town: 'Shelbyville' })).toBe('No {{placeholders}} found in SOUL.md/AGENTS.md/persona for its setup fields, so applying values would change nothing. ' +
      'Put {{town}} (The town you shop in) where its value belongs, save, then press Apply values.');
    expect(p.soul()).toBe(SOUL.replace('{{town}}', 'Springfield') + ADDED);
    expect(p.w.store.getAgent(p.id)!.paramValues).toEqual({ town: 'Springfield' });
  });

  it('beside a field that is still used, Apply values names the one in no file, each time', async () => {
    const p = await personalityOn({ agents: 'Write in a {{tone}} tone.\n', fields: [TOWN, TONE] });
    await p.apply({ town: 'Springfield', tone: 'warm' });
    await p.editSoul((shown) => shown + ADDED);
    for (const tone of ['brisk', 'brisk']) {
      expect(await p.apply({ town: 'Shelbyville', tone })).toBe('Values applied, but ⚠ {{town}} (The town you shop in): in no file, so not filled in anywhere. ' +
        'To use it, put {{town}} back where its value stands, save, then press Apply values; or take the field out under Setup fields.');
      expect(p.agentsMd()).toContain('Write in a brisk tone.');
      expect(p.soul()).toContain('Springfield');
    }
  });

  it('an upload over it, from the Files tab, says the same', async () => {
    const p = await personalityOn();
    await p.apply({ town: 'Springfield' });
    const { slug } = p.w.store.getAgent(p.id)!;
    const up = await p.w.f.inject({ method: 'PUT', url: `/v1/agents/${p.id}/fs/file?path=${encodeURIComponent(`.openclaw/agents/${slug}/agent`)}&name=SOUL.md&overwrite=1`,
      headers: { ...as(), 'content-type': 'application/octet-stream' }, payload: Buffer.from('You help with meals.\n') });
    expect(up.statusCode, up.body).toBe(200);
    expect(up.json().warning).toMatch(/^SOUL\.md no longer uses the setup field \{\{town\}\} \(The town you shop in\)/);
    expect(p.soul()).toBe('You help with meals.\n');
  });
});

describe('Push to children', () => {
  it("is refused while the master's SOUL.md has lost a field a child still has, and goes out once it is back", async () => {
    const p = await personalityOn();
    await p.apply({ town: 'Springfield' });
    const child = (await p.childIn('Shelbyville'))!;
    expect(child.soul()).toContain('They do their shopping in Shelbyville.');
    await p.editSoul((shown) => shown + ADDED);
    expect(await p.push()).toBe("Nothing was pushed. Kitchen's SOUL.md no longer uses {{town}} (The town you shop in), which Second kitchen still has: a push would put Kitchen's own text there. " +
      'In Kitchen, put {{town}} back where its value stands, save, then push again; or take the field out under Setup fields first.');
    expect(child.soul()).toBe(SOUL.replace('{{town}}', 'Shelbyville'));
    await p.editSoul((shown) => shown.replace('Springfield', '{{town}}'));
    expect(await p.push()).toBe('Pushed to 1/1 children.');
    expect(child.soul()).toBe(SOUL.replace('{{town}}', 'Shelbyville') + ADDED);
  });

  it('goes out as before with every field in place, and with a field the master took out for good', async () => {
    const p = await personalityOn();
    await p.apply({ town: 'Springfield' });
    const child = (await p.childIn('Shelbyville'))!;
    expect(await p.push()).toBe('Pushed to 1/1 children.');
    expect(child.soul()).toBe(SOUL.replace('{{town}}', 'Shelbyville'));
    await p.editSoul(() => 'You help with meals.\n');
    expect(await p.push()).toMatch(/^Nothing was pushed\./);
    await p.declare([]);
    expect(await p.push()).toBe('Pushed to 1/1 children.');
    expect(child.soul()).toBe('You help with meals.\n');
  });

  it("goes out when a field was moved to another text, or taken out of one of the two that used it: the child keeps its own value", async () => {
    const line = 'They do their shopping in Springfield.\n';
    const p = await personalityOn();
    await p.apply({ town: 'Springfield' });
    const child = (await p.childIn('Shelbyville'))!;
    await p.editSoul((shown) => { expect(shown).toContain(line); return shown.replace(line, ''); });
    await p.edit('AGENTS.md', (shown) => shown + 'They shop in {{town}}.\n');
    expect(await p.apply({ town: 'Springfield' })).toBe(APPLIED);
    expect(await p.push()).toBe('Pushed to 1/1 children.');
    expect(child.soul()).toBe('You help the family plan its meals.\n');
    expect(child.agentsMd()).toContain('They shop in Shelbyville.');
    // In two texts from here on, then taken out of one of them.
    await p.editSoul((shown) => shown + 'Shops are in {{town}}.\n');
    expect(await p.push()).toBe('Pushed to 1/1 children.');
    expect(child.soul()).toContain('Shops are in Shelbyville.');
    await p.editSoul((shown) => shown.replace('Shops are in {{town}}.\n', ''));
    expect(await p.push()).toBe('Pushed to 1/1 children.');
    expect(child.soul()).toBe('You help the family plan its meals.\n');
    expect(child.agentsMd()).toContain('They shop in Shelbyville.');
    // Lost from the last one that used it: refused, as ever.
    await p.apply({ town: 'Springfield' });
    await p.edit('AGENTS.md', (shown) => { expect(shown).toContain('They shop in Springfield.'); return shown + ADDED; });
    expect(await p.push()).toMatch(/^Nothing was pushed\. Kitchen's AGENTS\.md no longer uses \{\{town\}\}/);
    expect(child.agentsMd()).toContain('They shop in Shelbyville.');
  });

  it('is refused for a description saved in the app too, and that save says so', async () => {
    const p = await personalityOn();
    await p.send(`/v1/agents/${p.id}`, { method: 'PATCH', body: { persona: 'Plans meals in {{town}}' } });
    await p.apply({ town: 'Springfield' });
    const child = (await p.childIn('Shelbyville'))!;
    expect(p.w.store.getAgent(child.id)!.persona).toBe('Plans meals in Shelbyville');
    p.$('editDesc').value = 'Plans cheap meals in Springfield';
    await p.c.saveDescription();
    expect(p.said.at(-1)).toMatch(/^Description saved, but ⚠ The description no longer uses the setup field \{\{town\}\}/);
    await p.c.refresh();
    expect(await p.push()).toMatch(/^Nothing was pushed\. Kitchen's description no longer uses \{\{town\}\}/);
    expect(p.w.store.getAgent(child.id)!.persona).toBe('Plans meals in Shelbyville');
  });

  it('after a merge ("Merge + Push"), refused, says why it went no further', async () => {
    const p = await personalityOn();
    await p.apply({ town: 'Springfield' });
    const child = (await p.childIn('Shelbyville'))!;
    await p.editSoul((shown) => shown + ADDED);
    p.w.store.memoryProposals.insertProposal({ id: 'pr-1', masterAgentId: p.id, childAgentId: child.id, childName: 'Second kitchen', text: 'Buy rice in bulk.' });
    p.c.proposalsMasterId = p.id;
    p.c.loadMasterProposals = async () => {};
    await p.c.resolveProposal('pr-1', 'merge', true);
    expect(p.said.at(-1)).toMatch(/^Merged into the master's AGENTS\.md, but not pushed to the children: Nothing was pushed\. Kitchen's SOUL\.md no longer uses \{\{town\}\}/);
    expect(p.agentsMd()).toContain('Buy rice in bulk.');
    expect(child.soul()).toBe(SOUL.replace('{{town}}', 'Shelbyville'));
  });
});

describe('New child', () => {
  it("is not made with an answer none of the master's files uses, and says why", async () => {
    const p = await personalityOn();
    await p.apply({ town: 'Springfield' });
    await p.editSoul((shown) => shown + ADDED);
    expect(await p.childIn('Shelbyville')).toBeUndefined();
    expect(p.said.at(-1)).toBe("Not made: none of Kitchen's files uses {{town}} (The town you shop in), so the child would not get that answer. " +
      'In Kitchen, put {{town}} back where its value stands, save, then make the child; or take the field out under Setup fields.');
    // Left blank, or the master's own answer: nothing to lose, so made, as the master's text reads.
    expect((await p.childIn(''))!.soul()).toContain('Springfield');
    expect((await p.childIn('Springfield', 'Same town'))!.soul()).toContain('Springfield');
    await p.editSoul((shown) => shown.replace('Springfield', '{{town}}'));
    expect((await p.childIn('Shelbyville', 'Third kitchen'))!.soul()).toBe(SOUL.replace('{{town}}', 'Shelbyville') + ADDED);
  });
});
