import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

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
 * MUTUAL holds the pairs that exist today. A new pair fails: import the
 * other way through a smaller module (a type or helper moved down to
 * src/domain/ or a folder of shared primitives), or pass a function in from
 * where the services are built (src/api/routes.ts). A pair that is no longer
 * mutual fails too, so it is taken off and the list only shrinks.
 *
 * Type-only and dynamic imports count, as in the layers test: a type from
 * another folder still ties the two together.
 */
const MUTUAL = new Set<string>([
]);

/**
 * The folders of shared primitives: what many features need and none owns
 * (src/orchestrator/coordination/: the agent's reservation, its durable
 * operations, a confirmed stop, a wait for a container, the rebuilds refused
 * at render, the compactions running now, the door policies last asserted).
 * They import no feature folder, so any folder may import them without
 * making a pair: only src/domain/, src/store/, src/util/, types from
 * src/providers/, and their own folder.
 */
const PRIMITIVES = ['coordination'];
const PRIMITIVES_MAY_IMPORT = ['domain', 'store', 'util'];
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

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
}

/** Every relative module a file names: static, re-export, side-effect, dynamic and `import('…')` types. */
function importsOf(text: string): string[] {
  const out: string[] = [];
  const forms = [
    /\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g,
    /\bimport\s*['"](\.{1,2}\/[^'"]+)['"]/g,
    /\bimport\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g,
  ];
  for (const re of forms) for (const m of text.matchAll(re)) out.push(m[1]!);
  return out;
}

/** `from>to` for each folder of src/orchestrator/ that imports another, with the files that do it. */
function folderEdges(): Map<string, string[]> {
  const folders = new Set(readdirSync(ORCH, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name));
  const edges = new Map<string, string[]>();
  for (const file of tsFiles(ORCH)) {
    const from = relative(ORCH, file).split('/')[0]!;
    if (!folders.has(from)) continue;
    for (const spec of importsOf(readFileSync(file, 'utf8'))) {
      const target = relative(ORCH, resolve(dirname(file), spec));
      if (target.startsWith('..')) continue;
      const to = target.split('/')[0]!;
      if (to === from || !folders.has(to)) continue;
      const key = `${from}>${to}`;
      edges.set(key, [...(edges.get(key) ?? []), relative(ORCH, file)]);
    }
  }
  return edges;
}

function mutualPairs(edges: Map<string, string[]>): Map<string, string> {
  const out = new Map<string, string>();
  for (const key of edges.keys()) {
    const [a, b] = key.split('>') as [string, string];
    if (a < b && edges.has(`${b}>${a}`)) {
      const files = (k: string) => [...new Set(edges.get(k))].slice(0, 3).join(', ');
      out.set(`${a} <-> ${b}`, `${a}→${b}: ${files(`${a}>${b}`)}; ${b}→${a}: ${files(`${b}>${a}`)}`);
    }
  }
  return out;
}

describe('src/orchestrator folders that import each other (HB-1620)', () => {
  const edges = folderEdges();
  const pairs = mutualPairs(edges);

  it('reads the folders and their imports', () => {
    expect(edges.size).toBeGreaterThan(40);
    expect(edges.has('lifecycle>provisioning')).toBe(true);
  });

  it('adds no new pair of folders that import each other', () => {
    const added = [...pairs].filter(([p]) => !MUTUAL.has(p)).map(([p, why]) => `${p} (${why})`);
    expect(added, 'Two orchestrator folders now import each other. Import one way only: move what both need to src/domain/ or a folder of shared primitives, or pass a function in where the services are built (src/api/routes.ts). See test/orchestratorFolders.test.ts.').toEqual([]);
  });

  it('lists no pair that no longer imports both ways (the list only shrinks)', () => {
    const gone = [...MUTUAL].filter((p) => !pairs.has(p));
    expect(gone, 'These folders no longer import each other: take them off MUTUAL in test/orchestratorFolders.test.ts.').toEqual([]);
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
      const files = tsFiles(join(ORCH, folder));
      expect(files.length, `${folder} has no files`).toBeGreaterThan(0);
      for (const file of files) {
        const text = readFileSync(file, 'utf8');
        for (const m of text.matchAll(/^(import|export)\s+(type\s+)?[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|import\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/gm)) {
          const spec = (m[3] ?? m[4])!;
          const typeOnly = Boolean(m[2]);
          const to = relative(SRC, resolve(dirname(file), spec));
          const [top, sub] = to.split('/');
          const ok = (top === 'orchestrator' && sub === folder)
            || PRIMITIVES_MAY_IMPORT.includes(top!)
            || (typeOnly && PRIMITIVES_MAY_IMPORT_TYPES.includes(top!));
          if (!ok) bad.push(`${relative(ORCH, file)} -> ${to}${typeOnly ? ' (type)' : ''}`);
        }
      }
    }
    expect(bad, 'A folder of shared primitives imports only src/domain/, src/store/, src/util/, types from src/providers/ and itself: move what it needs down, or keep the code that needs a feature in that feature.').toEqual([]);
  });
});
