import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { cycleChanges, cyclicGroups, importsOf, sourceFiles, type CycleBaseline } from './helpers/importCycles.js';

/**
 * The layers of src/ and the direction they may import in
 * (docs/architecture.md, "Intended dependency direction"; HB-0803):
 *
 *   api  ->  orchestrator  ->  ops  ->  mgmt  ->  openclaw  ->  providers  ->  embedder  ->  channels
 *     ->  store  ->  domain, config, secrets, util
 *
 * A folder may import its own rank or any lower one, never a higher one.
 * Type-only and dynamic imports count too: a type from a higher layer still
 * ties the lower one to it. The files at the top of src/ (index, cli, doctor)
 * may import anything; envCompat.ts is a leaf every layer may use.
 *
 * KNOWN is for a backwards import that cannot be fixed in the pull request
 * that finds it. It was emptied by HB-0805 and should stay empty; an entry
 * that no longer exists fails the test, so it can only shrink.
 */
const RANK: Record<string, number> = {
  domain: 0, config: 0, secrets: 0, util: 0, envCompat: 0,
  store: 1,
  channels: 2,
  embedder: 3,
  providers: 4,
  openclaw: 5,
  mgmt: 6,
  ops: 7,
  orchestrator: 8,
  api: 9,
  index: 10, cli: 10, doctor: 10,
};

/** `importing file -> imported module`, both relative to src/. */
const KNOWN = new Set<string>([]);

/** The existing directed edges within each strongly connected file group (HB-1654). */
const FILE_CYCLES: CycleBaseline = {};

const SRC = resolve(import.meta.dirname, '../src');

/** The layer a path under src/ belongs to: its first folder, or the file's own name at the top. */
function layerOf(srcRelative: string): string {
  const [first, ...rest] = srcRelative.split('/');
  return rest.length ? first! : first!.replace(/\.ts$/, '');
}

/** Each backwards import in the tree, as `file -> module`. */
function backwards(): string[] {
  const out: string[] = [];
  for (const [file, specs] of importsOf(sourceFiles(SRC))) {
    const from = relative(SRC, file).split(sep).join('/');
    const fromRank = RANK[layerOf(from)];
    for (const spec of specs) {
      const to = relative(SRC, resolve(dirname(file), spec)).split(sep).join('/').replace(/\.js$/, '.ts');
      if (to.startsWith('..')) continue;
      const toRank = RANK[layerOf(to)];
      if (fromRank === undefined || toRank === undefined) {
        out.push(`${from} -> ${to} (a layer this test has no rank for: add it to RANK)`);
        continue;
      }
      if (toRank > fromRank) out.push(`${from} -> ${to}`);
    }
  }
  return [...new Set(out)];
}

function fileGraph(root: string): Map<string, Set<string>> {
  const files = sourceFiles(root);
  const names = new Map(files.map((file) => [file, relative(root, file).split(sep).join('/')]));
  const graph = new Map<string, Set<string>>();
  for (const [file, specs] of importsOf(files)) {
    const targets = new Set<string>();
    for (const spec of specs) {
      const path = resolve(dirname(file), spec);
      // NodeNext imports spell the emitted .js, .mjs or .cjs extension.
      const source = path.replace(/\.(m|c)?js$/, '.$1ts');
      const declaration = source.replace(/\.(m|c)?ts$/, '.d.$1ts');
      const target = names.get(source) ?? names.get(declaration) ?? names.get(path);
      if (target !== undefined) targets.add(target);
    }
    graph.set(names.get(file)!, targets);
  }
  return graph;
}

describe('the import direction between layers', () => {
  it('reads every import form, and only relative ones', () => {
    const text = [
      `import { a } from '../orchestrator/a.js';`,
      `import type { B } from "../store/store.js";`,
      `export { c } from './c.js';`,
      `import '../ops/side.js';`,
      `const m = await import('../api/m.js');`,
      `type T = import('../orchestrator/browser.js').BrowserSpec;`,
      `export type { F } from './types.js';`,
      `const data = await import('./data.js', { with: { type: 'json' } });`,
      `import {\n  d,\n  e,\n} from '../domain/types.js';`,
      `import Fastify from 'fastify';`,
      `import { join } from 'node:path';`,
    ].join('\n');
    const dir = mkdtempSync(join(tmpdir(), 'hb-import-forms-'));
    try {
      const file = join(dir, 'forms.ts');
      writeFileSync(file, text);
      expect(importsOf([file]).get(file)).toEqual(new Set([
        '../api/m.js', '../domain/types.js', '../ops/side.js', '../orchestrator/a.js',
        '../orchestrator/browser.js', '../store/store.js', './c.js', './data.js', './types.js',
      ]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('places top-level files and folders in their layers', () => {
    expect(layerOf('api/routes.ts')).toBe('api');
    expect(layerOf('orchestrator/sub/x.ts')).toBe('orchestrator');
    expect(layerOf('index.ts')).toBe('index');
    expect(layerOf('envCompat.ts')).toBe('envCompat');
  });

  it('has a rank for every folder in src/', () => {
    const layers = readdirSync(SRC, { withFileTypes: true })
      .map((e) => (e.isDirectory() ? e.name : e.name.replace(/\.ts$/, '')));
    expect(layers.filter((l) => RANK[l] === undefined)).toEqual([]);
  });

  it('orders the six integration folders strictly between store and orchestrator', () => {
    const folders = ['channels', 'embedder', 'providers', 'openclaw', 'mgmt', 'ops'];
    let previous = 'store';
    for (const folder of [...folders, 'orchestrator']) {
      expect(RANK[folder], `${folder} must rank above ${previous}`).toBeGreaterThan(RANK[previous]!);
      previous = folder;
    }
  });

  it('no layer imports a higher one, beyond the known list', () => {
    const found = backwards();
    const added = found.filter((b) => !KNOWN.has(b));
    expect(added, 'A lower layer imports a higher one (docs/architecture.md, "Intended dependency direction"). '
      + 'Move what it needs down to the lower layer, or to src/domain/, instead of adding to KNOWN.').toEqual([]);
  });

  it('the known list names only imports that still exist (it only shrinks)', () => {
    const found = new Set(backwards());
    const gone = [...KNOWN].filter((k) => !found.has(k));
    expect(gone, 'Fixed: delete these from KNOWN in test/layers.test.ts.').toEqual([]);
  });
});

describe('cycles among src/ files (HB-1654)', () => {
  const cycle = new Map([
    ['a', new Set(['b'])],
    ['b', new Set(['c'])],
    ['c', new Set(['a'])],
  ]);
  const baseline = { a: ['b'], b: ['c'], c: ['a'] };
  const fixtures = resolve(import.meta.dirname, 'fixtures/import-cycles');

  it('skips commented-out imports and reads dynamic imports containing comments', () => {
    expect(fileGraph(fixtures).get('a/comments.ts')).toEqual(new Set(['b/module.ts']));
  });

  it('resolves a .js specifier to its .ts file ahead of its .d.ts file', () => {
    expect(fileGraph(fixtures).get('a/resolution.ts')).toEqual(new Set(['b/module.ts']));
  });

  it('finds a three-node cycle and passes a chain', () => {
    const chain = new Map(cycle).set('c', new Set());
    expect(cyclicGroups(cycle)).toEqual([['a', 'b', 'c']]);
    expect(cycleChanges(cycle, {})).toEqual({ added: ['a -> b', 'b -> c', 'c -> a'], stale: [] });
    expect(cycleChanges(chain, {})).toEqual({ added: [], stale: [] });
    expect(cycleChanges(chain, baseline)).toEqual({ added: [], stale: ['a -> b', 'b -> c', 'c -> a'] });
  });

  it('reports a swapped mutual pair even when the number of cyclic edges stays the same', () => {
    const withPair = new Map(cycle).set('a', new Set(['b', 'c']));
    expect(cyclicGroups(withPair)).toEqual([['a', 'b', 'c']]);
    expect(cycleChanges(withPair, { ...baseline, b: ['a', 'c'] })).toEqual({ added: ['a -> c'], stale: ['b -> a'] });
  });

  it('reports a one-file cycle when a file imports itself', () => {
    const selfLoop = new Map([['a', new Set(['a'])]]);
    expect(cycleChanges(selfLoop, {})).toEqual({ added: ['a -> a'], stale: [] });
  });

  it('allows only the existing file cycles and retires stale baseline edges', () => {
    expect(cycleChanges(fileGraph(SRC), FILE_CYCLES), 'Break added file cycles. Remove stale edges from FILE_CYCLES.').toEqual({ added: [], stale: [] });
  });
});
