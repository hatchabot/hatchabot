import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { cycleChanges, importsOf, sourceFiles, type CycleBaseline } from './helpers/importCycles.js';

/**
 * The folders of src/orchestrator/ and which of them import each other
 * (HB-1620; docs/architecture.md, "Intended dependency direction").
 *
 * test/layers.test.ts ranks only the top folders of src/, so inside the
 * orchestrator any feature could import any other. Two folders that import
 * each other are one module cut in two: neither can change, be tested or be
 * understood without the other. The 2026-12-03 audit found 19 such pairs, 14
 * of them with lifecycle, mostly for the reservation (busy.ts), operations
 * and provision.ts living in a feature folder. The reservation, operations,
 * the confirmed stop, the wait for a container and the rebuilds refused at
 * render are now a folder of shared primitives (PRIMITIVES, below), and
 * provision.ts is gone: what features used is in those features, and the
 * builds themselves (setup, rebuild, the runtime spec, the memory re-index)
 * are provisioning/, which lifecycle imports and which imports no lifecycle.
 * The pure rules other features read of lifecycle (what a source allows, how
 * long an idle agent runs) are in src/domain/. Members read two things the
 * channels folder held: the shapes of a chat user's id (src/domain/
 * channelIds.ts) and the memo of door policies asserted (coordination/
 * dmPolicyMemo.ts), so channels imports members and not the other way.
 *
 * FOLDER_CYCLES lists the directed edges within each existing strongly
 * connected group. This catches cycles of any length, including new return
 * edges inside an existing group. Edges that leave all cycles must be removed
 * from the baseline.
 *
 * Type-only and dynamic imports count, as in the layers test: a type from
 * another folder still ties the two together.
 */
const FOLDER_CYCLES: CycleBaseline = {
  backups: ['provisioning'],
  channels: ['transfer'],
  memory: ['channels', 'transfer', 'usage'],
  provisioning: ['channels', 'memory', 'sources', 'usage'],
  sources: ['usage'],
  transfer: ['backups', 'provisioning', 'sources', 'usage'],
  usage: ['channels'],

  // The type import from members to console closes this cycle.
  console: ['google'],
  google: ['members'],
  members: ['console'],
};

/**
 * The folders of shared primitives: what many features need and none owns
 * (src/orchestrator/coordination/: the agent's reservation, its durable
 * operations, a confirmed stop, a wait for a container, the rebuilds refused
 * at render, the compactions running now, the door policies last asserted).
 * They import no feature folder, so any folder may import them without
 * making a pair: only src/domain/, src/config/ (the settings catalogue, rank 0
 * like domain), src/store/, src/util/, types from src/providers/, and their
 * own folder.
 */
const PRIMITIVES = ['coordination'];
const PRIMITIVES_MAY_IMPORT = ['domain', 'config', 'store', 'util'];
const PRIMITIVES_MAY_IMPORT_TYPES = ['providers'];

/**
 * How many other folders import lifecycle, the hub: a ceiling that only
 * falls. 20 of 27 at the 2026-12-03 audit, most of them for a primitive;
 * 12 once those were a folder of their own, 8 once the parts of
 * provision.ts that features used went to those features, 5 once the builds
 * were provisioning/, 1 once the pure rules features read of it were in
 * src/domain/, 0 once the AI sources service named the shapes of the
 * lifecycle parts it is handed instead of importing their types (HB-1620).
 * What a feature needs of lifecycle is a sign
 * it is a primitive (to coordination/) or a part of its own (its own module,
 * in its own folder), not a reason to import the lifecycle service.
 */
const LIFECYCLE_IMPORTED_BY = 0;

const ORCH = resolve(import.meta.dirname, '../src/orchestrator');

/** `from>to` for each folder of src/orchestrator/ that imports another, with the files that do it. */
function folderEdges(root: string): Map<string, string[]> {
  const folders = new Set(readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name));
  const edges = new Map<string, string[]>();
  for (const [file, specs] of importsOf(sourceFiles(root))) {
    const from = relative(root, file).split(sep)[0]!;
    if (!folders.has(from)) continue;
    for (const spec of specs) {
      const target = relative(root, resolve(dirname(file), spec));
      if (target.startsWith('..')) continue;
      const to = target.split(sep)[0]!;
      if (to === from || !folders.has(to)) continue;
      const key = `${from}>${to}`;
      edges.set(key, [...(edges.get(key) ?? []), relative(root, file)]);
    }
  }
  return edges;
}

function folderGraph(edges: Map<string, string[]>): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const key of edges.keys()) {
    const [from, to] = key.split('>') as [string, string];
    if (!graph.has(from)) graph.set(from, new Set());
    if (!graph.has(to)) graph.set(to, new Set());
    graph.get(from)!.add(to);
  }
  return graph;
}

describe('src/orchestrator folder dependencies (HB-1620, HB-1655)', () => {
  const edges = folderEdges(ORCH);

  it('skips commented-out imports and reads dynamic imports containing comments', () => {
    const fixtures = resolve(import.meta.dirname, 'fixtures/import-cycles');
    const fixtureEdges = folderEdges(fixtures);
    expect(fixtureEdges.get('a>b')).toContain(join('a', 'comments.ts'));
    expect(folderGraph(fixtureEdges).get('a')).toEqual(new Set(['b']));
  });

  it('reads the folders and their imports', () => {
    expect(edges.size).toBeGreaterThan(40);
    expect(edges.has('lifecycle>provisioning')).toBe(true);
  });

  it('allows only the existing folder cycles and retires stale baseline edges', () => {
    const { added, stale } = cycleChanges(folderGraph(edges), FOLDER_CYCLES);
    const imports = added.map((edge) => {
      const files = [...new Set(edges.get(edge.replace(' -> ', '>')))].slice(0, 3);
      return `${edge} (${files.join(', ')})`;
    });
    expect({ added: imports, stale }, 'Break added folder cycles by moving a shared dependency down or passing a function in. '
      + 'Remove stale edges from FOLDER_CYCLES.').toEqual({ added: [], stale: [] });
  });

  it('no more folders import lifecycle than its ceiling (it only falls)', () => {
    const by = [...edges.keys()].filter((k) => k.endsWith('>lifecycle')).map((k) => k.split('>')[0]!).sort();
    expect(by.length, `More folders import lifecycle than LIFECYCLE_IMPORTED_BY: import a primitive from coordination/, or the part you need from its own module. Now: ${by.join(', ')}`).toBeLessThanOrEqual(LIFECYCLE_IMPORTED_BY);
    expect(by.length, `Fewer folders import lifecycle: lower LIFECYCLE_IMPORTED_BY to ${by.length} in test/orchestratorFolders.test.ts. Now: ${by.join(', ')}`).toBe(LIFECYCLE_IMPORTED_BY);
  });

  it('a folder of shared primitives imports no feature folder', () => {
    const SRC = resolve(ORCH, '..');
    const bad: string[] = [];
    for (const folder of PRIMITIVES) {
      const files = sourceFiles(join(ORCH, folder));
      expect(files.length, `${folder} has no files`).toBeGreaterThan(0);
      for (const file of files) {
        const text = readFileSync(file, 'utf8');
        for (const m of text.matchAll(/^(import|export)\s+(type\s+)?[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|import\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/gm)) {
          const spec = (m[3] ?? m[4])!;
          const typeOnly = Boolean(m[2]);
          const to = relative(SRC, resolve(dirname(file), spec));
          const [top, sub] = to.split(sep);
          const ok = (top === 'orchestrator' && sub === folder)
            || PRIMITIVES_MAY_IMPORT.includes(top!)
            || (typeOnly && PRIMITIVES_MAY_IMPORT_TYPES.includes(top!));
          if (!ok) bad.push(`${relative(ORCH, file)} -> ${to}${typeOnly ? ' (type)' : ''}`);
        }
      }
    }
    expect(bad, 'A folder of shared primitives imports only src/domain/, src/config/, src/store/, src/util/, types from src/providers/ and itself: move what it needs down, or keep the code that needs a feature in that feature.').toEqual([]);
  });
});
