import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { COVERAGE } from '../src/mgmt/coverage.js';
import { MANIFEST } from '../src/mgmt/tools.js';
import { REST_TOOLS, type RestCtx } from '../src/mgmt/restTools.js';

/**
 * The management chat must not quietly fall behind the app: every route that
 * changes something is either covered by a chat tool or deliberately left to
 * the app with a reason (src/mgmt/coverage.ts).
 */

/** Every .ts file under src/api/, its folders included (HB-0874). */
function apiFiles(dir = 'src/api'): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? apiFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
}

function mutatingRoutes(): string[] {
  const out = new Set<string>();
  for (const f of apiFiles()) {
    const s = readFileSync(f, 'utf8');
    for (const m of s.matchAll(/(\/\/ @mutates\s+)?app\.(get|post|put|patch|delete)\s*(?:<[\s\S]*?>)?\s*\(\s*'([^']+)'/g)) {
      if (m[2] !== 'get' || m[1]) out.add(`${m[2]!.toUpperCase()} ${m[3]}`);
    }
  }
  return [...out].sort();
}

describe('management chat coverage', () => {
  const routes = mutatingRoutes();

  it('finds the routes (sanity: the scan is not silently empty)', () => {
    expect(routes).toContain('GET /v1/moves/:id');
    expect(routes.length).toBeGreaterThan(100);
  });

  it('every route that changes something is covered by a tool, or marked app-only with a reason', () => {
    const missing = routes.filter((r) => !(r in COVERAGE));
    expect(missing, `Add these to src/mgmt/coverage.ts (a tool name, or "app: <reason>"):\n${missing.join('\n')}`).toEqual([]);
  });

  it('the ledger names only routes that exist', () => {
    const stale = Object.keys(COVERAGE).filter((r) => !routes.includes(r));
    expect(stale).toEqual([]);
  });

  it('every tool the ledger names is on the menu', () => {
    const tools = new Set(MANIFEST.map((t) => t.name));
    const named = Object.values(COVERAGE)
      .filter((v) => !v.startsWith('app:'))
      .flatMap((v) => v.split(',').map((x) => x.trim().split(' ')[0]!));
    expect(named.filter((n) => !tools.has(n))).toEqual([]);
  });

  it('app-only entries say which kind and why', () => {
    const bad = Object.entries(COVERAGE)
      .filter(([, v]) => v.startsWith('app:'))
      .filter(([, v]) => !/^app: (secret|fleet-wide\/irreversible|browser|internal|later) — .{8,}/.test(v));
    expect(bad).toEqual([]);
  });

  it("no chat tool, and nothing the management agent's door runs, can vouch for an agent's saved instructions (HB-1948)", async () => {
    // An agent's text must never vouch for itself: the look is a person's, in the page.
    expect(COVERAGE['POST /v1/agents/:id/params/originals']).toMatch(/^app: browser — /);
    // Neither the confirm nor the look is named in the code of the chat's tools (the menu, its REST tools, its API
    // client, the broker) or of the management agent's door and routes, however a path is put together.
    const dirs = ['src/mgmt', 'src/api/ops', 'src/orchestrator/ops'];
    const files = dirs.flatMap((d) => readdirSync(d).filter((f) => f.endsWith('.ts')).map((f) => join(d, f))).filter((f) => f !== 'src/mgmt/coverage.ts');
    expect(files).toContain('src/mgmt/restTools.ts');
    expect(files).toContain('src/api/ops/mgmtChat.ts');
    const naming = files.filter((f) => /params\/originals/.test(readFileSync(f, 'utf8').replace(/['"`+\s]/g, '').replace(/\/+/g, '/')));
    expect(naming).toEqual([]);
    // And no REST tool's call, built with whatever it is given, goes there.
    const ctx: RestCtx = {
      agent: { id: 'a1', name: 'Garden' },
      input: new Proxy({}, { get: (_t, k) => (typeof k === 'string' ? 'garden' : undefined), has: () => true }),
      resolve: async () => ({ id: 'a2', name: 'Shed' }),
      get: async () => [],
    };
    const paths: string[] = [];
    for (const tool of REST_TOOLS) {
      try { paths.push((await tool.call(ctx)).path); } catch { /* a tool that wants other input: its source was scanned above */ }
    }
    expect(paths.length).toBeGreaterThan(20);
    expect(paths.filter((p) => /\/params\/originals/.test(p))).toEqual([]);
  });

  it('the dangerous ones stay off the menu', () => {
    for (const r of ['DELETE /v1/agents/:id', 'POST /v1/runtime/images/promote', 'POST /v1/ai-profiles', 'POST /v1/agents/:id/channel-token', 'POST /v1/agents/:id/env']) {
      expect(COVERAGE[r], r).toMatch(/^app: (secret|fleet-wide\/irreversible)/);
    }
  });
});
