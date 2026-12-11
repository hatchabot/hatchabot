import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isStringLiteral } from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';

export function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.[cm]?[jt]s$/.test(entry.name) ? [path] : [];
  });
}

/** Relative specifiers in static imports, re-exports, side effects, dynamic imports and import types. */
export function importsOf(files: string[]): Map<string, Set<string>> {
  // TypeScript 7 exposes the parsed imports through its compiler API.
  const api = new API();
  try {
    const snapshot = api.updateSnapshot({ openFiles: files });
    const imports = new Map<string, Set<string>>();
    for (const file of files) {
      const parsed = snapshot.getDefaultProjectForFile(file)?.program.getSourceFile(file);
      if (!parsed) throw new Error(`TypeScript could not parse ${file}`);
      const specs = parsed.imports.filter(isStringLiteral).map((node) => node.text);
      imports.set(file, new Set(specs.filter((spec) => spec.startsWith('./') || spec.startsWith('../'))));
    }
    return imports;
  } finally {
    api.close();
  }
}

type Graph = ReadonlyMap<string, ReadonlySet<string>>;
export type CycleBaseline = Readonly<Record<string, readonly string[]>>;

/** Kosaraju's algorithm, keeping only components containing a cycle. */
export function cyclicGroups(graph: Graph): string[][] {
  const reversed = new Map<string, Set<string>>();
  for (const node of graph.keys()) reversed.set(node, new Set());
  for (const [from, targets] of graph) {
    for (const to of targets) reversed.get(to)!.add(from);
  }

  const seen = new Set<string>();
  function visit(edges: Graph, node: string, finished: string[]): void {
    if (seen.has(node)) return;
    seen.add(node);
    for (const target of edges.get(node)!) visit(edges, target, finished);
    finished.push(node);
  }

  const finished: string[] = [];
  for (const node of graph.keys()) visit(graph, node, finished);
  seen.clear();
  const groups: string[][] = [];
  for (const node of finished.reverse()) {
    const group: string[] = [];
    visit(reversed, node, group);
    if (group.length > 1 || (group.length === 1 && graph.get(node)!.has(node))) {
      groups.push(group.sort());
    }
  }
  return groups;
}

/** Every edge within a strongly connected group belongs to a cycle. */
export function cycleChanges(graph: Graph, baseline: CycleBaseline): { added: string[]; stale: string[] } {
  const found = new Set<string>();
  for (const group of cyclicGroups(graph)) {
    const members = new Set(group);
    for (const from of group) {
      for (const to of graph.get(from)!) {
        if (members.has(to)) found.add(`${from} -> ${to}`);
      }
    }
  }
  const known = new Set(Object.entries(baseline).flatMap(([from, targets]) => targets.map((to) => `${from} -> ${to}`)));
  return {
    added: [...found].filter((edge) => !known.has(edge)).sort(),
    stale: [...known].filter((edge) => !found.has(edge)).sort(),
  };
}
