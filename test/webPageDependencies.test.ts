import { readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { readPageScripts } from '../scripts/page-source.mjs';
// @ts-expect-error — plain JavaScript, shared with check:web
import { crossFileUses, offersOf, registeredActions, topNames } from '../scripts/web-sinks.mjs';
import { cyclicGroups } from './helpers/importCycles.js';

it('counts writes to another script’s binding, including a write after a read', () => {
  const names = ['id', 'count', 'rest', 'key', 'field', 'list', 'item', 'local'];
  const owners = new Map(names.map(name => [name, 'owner.js']));
  const code = `
    function edit(local) {
      show(id); id ||= local; count++; ({[key]: field = id, ...rest} = local);
      for (item of list) local[item] = id;
      list[0] = local; local = null;
    }
  `;
  expect(crossFileUses(code, 'reader.js', owners, { writesOnly: true }).map((u: { name: string }) => u.name))
    .toEqual(['id', 'count', 'field', 'rest', 'item']);
});

it('resolves qualified globals and counts every external registration reference', () => {
  const owners = new Map(['drawer', 'other', 'action'].map(name => [name, 'owner.js']));
  const code = `
    registerActions({ action, extra: () => other++ }); drawer = false;
    function set(drawer) { window.drawer = drawer; }
    function local(window) { window.action++; }
    globalThis['other']++;
  `;
  const uses = (source: string) => crossFileUses(source, 'actions.js', owners, { writesOnly: true })
    .map((u: { name: string }) => u.name);
  expect(uses(code)).toEqual(['other', 'drawer']);
  expect(uses('function set(drawer) { window.drawer = drawer; }')).toEqual(['drawer']);
  expect(uses("globalThis['other']++")).toEqual(['other']);
  for (const receiver of ['self', 'window.self', 'window.window', 'globalThis.window.self', "self['globalThis']"]) {
    expect(uses(receiver + '.drawer = true'), receiver).toEqual(['drawer']);
  }
  expect(uses('function local(window) { window.self.drawer = false; }')).toEqual([]);
  expect(uses('window.drawer.other++')).toEqual([]);
  expect(() => uses('window.self[key] = true')).toThrow(/computed global/);
  expect(uses('window[`drawer`] = true')).toEqual(['drawer']);
  expect(() => uses('window[key] = true')).toThrow(/computed global/);
  expect(uses('registerPageHooks("home", { fleetDrawing() { const page = window; page.drawer = false; } })')).toEqual(['drawer']);
  expect(uses('const page = self; function f(page) { page.drawer = false; }')).toEqual([]);
  expect(uses('function draw() { dest.drawer = false; } const root = window.self, dest = root;')).toEqual(['drawer']);
  const hook = 'registerPageHooks("operations", { fleetReceived(page = window) { page.renderV2 = () => {}; } })';
  expect(crossFileUses(hook, 'operations.js', new Map([['renderV2', 'home.js']]), { writesOnly: true }))
    .toMatchObject([{ name: 'renderV2', from: 'home.js' }]);
  const read = (source: string) => crossFileUses(source, 'actions.js', owners).map((u: { name: string }) => u.name);
  expect(read('function local(window) { return window.drawer; }')).toEqual([]);
  expect(read('registerActions({ action }); registerActions({ other });')).toEqual(['action', 'other']);
});

it('only the markup dispatcher looks actions up, including actions owned by Settings', () => {
  const core = readPageScripts('web/index.html').find(s => s.src === 'core.js')!.code;
  const problems = (code: string) => {
    const errors: string[] = [];
    registeredActions(code, (message: string) => errors.push(message), 'core.js');
    return errors;
  };
  expect(problems(core)).toEqual([]);
  const fallback = core.replace('return pageActions[name];', 'return pageActions[name] || pageActions.openAiDlg;');
  expect(problems(fallback)).toContain('only the markup dispatcher may look up a page action');
  for (const lookup of ["actionFor('openAiDlg')", 'pageActions.openAiDlg']) {
    expect(problems(core + `\nfunction reopenSettings() { ${lookup}('access'); }`)).toContain('only the markup dispatcher may look up a page action');
  }
});

// These bindings have one owner. Swapping two external writers can leave the totals unchanged.
const ownedBindings: Record<string, string[]> = {
  'panels.js': ['inviteOpening'],
  'core.js': ['profiles', 'hosts'],
  'cards.js': ['agents', 'agentsLoaded', 'pairings', 'pairTick'],
  'security.js': ['members'],
  'console.js': ['consoleTabs', 'consoleGuest', 'consoleAgentId', 'consoleGuestAgentId', 'consoleUrl', 'consoleHashTried'],
  'sources.js': ['aiRowsDrawn', 'moveSourceState', 'applyModelState', 'migrateState'],
  'start.js': ['reportCur', 'reportLoading'],
  'signin.js': ['appConfig'],
  'classes.js': ['agentClasses'],
  'home.js': ['v2SectionsNow'],
  'sheet.js': ['v2UsageCache'],
  'templates.js': ['sendOpening', 'inboxShares', 'inboxNext', 'inboxTotal'],
  'setup.js': ['setupOpen', 'setupDrawn', 'poolAvail'],
  'images.js': ['rtCapsOpen'],
  'spend.js': ['spendPickOpen'],
  'channels.js': ['bp'],
};

it('ratchets the largest page-script cycle and the mutable names shared across files', () => {
  const shared = new Set<string>(), written = new Set<string>();
  const offered = new Map<string, string[]>(), taken = new Map<string, Set<string>>();
  let largest: string[] = [];
  const mutualPairs = new Set<string>();
  for (const page of readdirSync('web').filter(name => name.endsWith('.html'))) {
    const scripts = readPageScripts('web/' + page);
    const owners = new Map<string, string>(), mutable = new Set<string>();
    for (const { src, code } of scripts) {
      if (!src) throw new Error('Expected an external page script in ' + page);
      offered.set(src, offersOf(code)?.names ?? []);
      for (const { name } of topNames(code)) owners.set(name, src);
      for (const { name } of topNames(code, { mutableOnly: true })) mutable.add(name);
    }
    if (page === 'index.html') {
      for (const [file, names] of Object.entries(ownedBindings)) {
        for (const name of names) expect(owners.get(name), name).toBe(file);
      }
      for (const retired of ['usageAgentId', 'sendAgentId', 'invShare', 'invWebFor', 'discordPool', 'slackPool', 'pendingTodoName']) {
        expect(owners.has(retired), retired + ' no longer needs a page binding').toBe(false);
      }
    }
    const graph = new Map<string, Set<string>>();
    for (const { src, code } of scripts) {
      const edges = new Set<string>();
      graph.set(src!, edges);
      for (const { from, name } of crossFileUses(code, src, owners)) {
        edges.add(from);
        if (!taken.has(from)) taken.set(from, new Set());
        taken.get(from)!.add(name);
        if (mutable.has(name)) shared.add(from + '/' + name);
      }
      for (const { from, name } of crossFileUses(code, src, owners, { writesOnly: true })) {
        written.add(from + '/' + name);
        const protectedNames = ownedBindings[from] ?? [];
        expect(protectedNames, src + ' writes ' + from + '/' + name).not.toContain(name);
      }
    }
    for (const [src, edges] of graph) {
      for (const other of edges) if (other > src && graph.get(other)?.has(src)) mutualPairs.add(src + ' / ' + other);
    }
    if (page === 'index.html') {
      expect.soft([...graph.get('core.js')!], 'core uses only its own helpers').toEqual([]);
    }
    for (const group of cyclicGroups(graph)) if (group.length > largest.length) largest = group;
  }
  for (const [src, names] of offered) {
    expect([...names].sort(), 'offers of ' + src).toEqual([...(taken.get(src) ?? [])].sort());
  }
  // Record a lower ceiling in the change that achieves it. The graph uses check:web's
  // ordinary name references, including registrations. A binding
  // write counts once per name, across all consumers, regardless of property writes.
  expect.soft(mutualPairs.size, [...mutualPairs].sort().join(', ')).toBe(39);
  expect.soft(largest.length, largest.join(', ')).toBe(26);
  expect.soft(shared.size, [...shared].sort().join(', ')).toBe(28);
  expect.soft(written.size, [...written].sort().join(', ')).toBe(0);
});
