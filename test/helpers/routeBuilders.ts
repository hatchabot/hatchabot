import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Node } from '@oxc-project/types';
import { parseAst } from 'vite';

const apiPath = resolve('src/api');
export const routesPath = resolve(apiPath, 'routes.ts');

/** Type positions have no wiring. These TS nodes wrap an expression that does. */
export function runtimeNode(n: Node): Node {
  switch (n.type) {
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSInstantiationExpression':
      return runtimeNode(n.expression);
    default: return n;
  }
}

export function walkRuntime(node: Node, visit: (n: Node) => boolean | void): void {
  const n = runtimeNode(node);
  if (n.type.startsWith('TS') || visit(n) === false) return;
  for (const value of Object.values(n)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child && typeof child === 'object' && 'type' in child) walkRuntime(child, visit);
    }
  }
}

type Target = { file: string; name: string };

// API implementations the root uses as individual services or input readers.
// All other API calls from construction must themselves pass the builder checks.
// Key by module and export so aliasing a new helper to a familiar name cannot exempt it.
const leaves = new Map(Object.entries({
  'agentChecks': ['createAgentChecks'],
  'bootSchedules': ['serviceIntervals', 'serviceRestart'],
  'chat/webChat': ['createWebChatTurns'],
  'console/consoleRoutes': ['createConsoleSessionReaders', 'consoleSessionWatch'],
  'console/consoleSessionEvents': ['createConsoleSessionEvents'],
  'latePorts': ['latePorts'],
  'machine/pageRoutes': ['createPageScripts'],
  'machine/reachRoutes': ['createPublicSwitch'],
  'operationReplies': ['createOperationReplies'],
  'ops/mgmtChat': ['createOpsDoorHandlers'],
  'ops/mgmtLlm': ['iconCompleterFor'],
  'ops/problemReportRoutes': ['reportAddressHosts', 'reportVersion'],
  'proxyListener': ['proxyPort', 'proxyListenerState'],
  'publicAccess': ['createPublicAccessRecord'],
  'requestHolds': ['createRequestHolds'],
  'signIn/accountsAuth': ['hashPassword'],
  'signIn/auth': ['createSignInThrottle', 'localAccountsForMode'],
  'signIn/identity': ['createIdentityVerifier'],
  'signIn/signinLink': ['signinLinkAudience'],
  'usage/requestLedger': ['createRequestLedger'],
}).map(([file, names]) => [resolve(apiPath, file + '.ts'), names]));

export function routeModule(file: string, source: string) {
  const body = parseAst(source, { lang: 'ts' }).body;
  const imports = new Map<string, Target>();
  for (const imp of body) {
    if (imp.type !== 'ImportDeclaration' || imp.importKind === 'type' || !imp.source.value.startsWith('.')) continue;
    for (const s of imp.specifiers) {
      if (s.type === 'ImportSpecifier' && s.importKind !== 'type' && s.imported.type === 'Identifier') {
        imports.set(s.local.name, { file: resolve(dirname(file), imp.source.value.replace(/\.js$/, '.ts')), name: s.imported.name });
      }
    }
  }
  const functions = new Map(body.flatMap(item => {
    const fn = item.type === 'ExportNamedDeclaration' ? item.declaration : item;
    return fn?.type === 'FunctionDeclaration' && fn.id && fn.body ? [[fn.id.name, fn] as const] : [];
  }));
  function builder(name: string) {
    const fn = functions.get(name);
    if (!fn) throw Error('Missing builder ' + name + ' in ' + file);
    return fn;
  }
  function areaTarget(local: string): Target | undefined {
    const target = imports.get(local);
    if (!target) return functions.has(local) ? { file, name: local } : undefined;
    if (target.file.startsWith(apiPath + '/') && !leaves.get(target.file)?.includes(target.name)) return target;
  }
  return { body, imports, builder, areaTarget };
}

export function areaBuilders(entry = routesPath, read = (file: string) => readFileSync(file, 'utf8'),
  roots = ['buildRouteServices', 'buildSignInServices']): Target[] {
  const areas: Target[] = [];
  function visit({ file, name }: Target) {
    const mod = routeModule(file, read(file));
    walkRuntime(mod.builder(name).body!, n => {
      if (n.type !== 'CallExpression') return;
      const callee = runtimeNode(n.callee);
      const target = callee.type === 'Identifier' && mod.areaTarget(callee.name);
      if (!target || areas.some(a => a.file === target.file && a.name === target.name)) return;
      areas.push(target);
      visit(target);
    });
  }
  for (const name of roots) visit({ file: entry, name });
  return areas;
}
