import { join, sep } from 'node:path';
import { expect, it } from 'vitest';
import {
  isAssertionExpression, isParenthesizedExpression,
  isBinaryExpression, isBindingElement, isCallExpression, isDeleteExpression,
  isElementAccessExpression, isIdentifier, isImportClause, isImportDeclaration,
  isImportSpecifier, isNamespaceImport, isObjectBindingPattern, isParameterDeclaration,
  isPropertyAccessExpression, isStringLiteral, isVariableDeclaration, SyntaxKind,
  isMethodDeclaration, isObjectLiteralExpression, isPrivateIdentifier, isPropertyAssignment, isNoSubstitutionTemplateLiteral,
  type BindingElement, type Identifier, type ImportSpecifier, type Node, type SourceFile,
} from 'typescript/unstable/ast';
import { API, type Checker } from 'typescript/unstable/sync';
import { sourceFiles } from './helpers/importCycles.js';
import { envSettings } from '../src/config/envCatalog.js';

function unwrap(node: Node): Node {
  while (isAssertionExpression(node) || isParenthesizedExpression(node)) node = node.expression;
  return node;
}

function memberName(node: Node): string | undefined {
  if (isPropertyAccessExpression(node)) return node.name.text;
  if (isElementAccessExpression(node) && isStringLiteral(node.argumentExpression)) return node.argumentExpression.text;
  return undefined;
}

function isRead(target: Node): boolean {
  const use = target.parent;
  return !isDeleteExpression(use) && !(isBinaryExpression(use) && use.left === target && use.operatorToken.kind === SyntaxKind.EqualsToken);
}

function isProcessModule(node: Node | undefined): boolean {
  return !!node && isStringLiteral(node) && (node.text === 'node:process' || node.text === 'process');
}

function importsProcess(node: Node): boolean {
  return isImportDeclaration(node) && node.importClause?.phaseModifier !== SyntaxKind.TypeKeyword && isProcessModule(node.moduleSpecifier);
}

function importsEnv(node: ImportSpecifier): boolean {
  return !node.isTypeOnly && (node.propertyName ?? node.name).text === 'env' && importsProcess(node.parent.parent.parent);
}

function bindingName(node: BindingElement): string | undefined {
  const name = node.propertyName ?? node.name;
  return name && (isIdentifier(name) || isStringLiteral(name)) ? name.text : undefined;
}

function bindingSource(node: BindingElement): Node | undefined {
  const declaration = node.parent.parent;
  return isObjectBindingPattern(node.parent) && (isVariableDeclaration(declaration) || isParameterDeclaration(declaration))
    ? declaration.initializer : undefined;
}

// Count where files acquire the process environment, including passing it whole.
// Track bindings at use sites to distinguish real port reads from unrelated fields.
function scanSettings(source: SourceFile, checker: Checker) {
  const reads: Node[] = [];
  const writes: Node[] = [];
  const portReads: Node[] = [];
  const localDeclaration = (node: Identifier) => checker.getSymbolAtLocation(node)
    ?.declarations.find((decl) => decl.path === source.path)?.resolve();

  function isProcess(node: Node, seen = new Set<number>()): boolean {
    node = unwrap(node);
    if (isCallExpression(node)) {
      return isIdentifier(node.expression) && node.expression.text === 'require' && isProcessModule(node.arguments[0]);
    }
    if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
      const host = node.expression;
      return memberName(node) === 'process' && isIdentifier(host)
        && (host.text === 'globalThis' || host.text === 'global') && !localDeclaration(host);
    }
    if (!isIdentifier(node)) return false;
    const local = localDeclaration(node);
    if (!local) return node.text === 'process';
    if (isNamespaceImport(local)) return importsProcess(local.parent.parent);
    if (isImportClause(local)) return importsProcess(local.parent);
    if (isVariableDeclaration(local) && local.initializer && !seen.has(local.pos)) {
      seen.add(local.pos);
      return isProcess(local.initializer, seen);
    }
    return false;
  }

  function isEnvAccess(node: Node): boolean {
    return (isPropertyAccessExpression(node) || isElementAccessExpression(node)) && memberName(node) === 'env' && isProcess(node.expression);
  }

  function bindsEnv(node: BindingElement): boolean {
    const from = bindingSource(node);
    return bindingName(node) === 'env' && !!from && isProcess(from);
  }

  function isEnvironment(node: Node, seen = new Set<number>()): boolean {
    node = unwrap(node);
    if (isEnvAccess(node)) return true;
    if (!isIdentifier(node)) return false;
    const bound = localDeclaration(node);
    if (!bound) return false;
    if (isImportSpecifier(bound)) return importsEnv(bound);
    if (isBindingElement(bound)) return bindsEnv(bound);
    if (!(isVariableDeclaration(bound) || isParameterDeclaration(bound)) || !bound.initializer || seen.has(bound.pos)) return false;
    seen.add(bound.pos);
    return isEnvironment(bound.initializer, seen);
  }

  function mutatesEnv(target: Node): boolean {
    target = unwrap(target);
    return isEnvAccess(target) || ((isElementAccessExpression(target) || isPropertyAccessExpression(target)) && isEnvironment(target.expression));
  }

  function visit(node: Node): void {
    if (isBinaryExpression(node) && node.operatorToken.kind >= SyntaxKind.FirstAssignment
      && node.operatorToken.kind <= SyntaxKind.LastAssignment && mutatesEnv(node.left)) writes.push(node);
    if (isDeleteExpression(node) && mutatesEnv(node.expression)) writes.push(node);
    if (isCallExpression(node) && (isPropertyAccessExpression(node.expression) || isElementAccessExpression(node.expression))
      && memberName(node.expression) === 'assign' && isIdentifier(node.expression.expression)
      && node.expression.expression.text === 'Object' && !localDeclaration(node.expression.expression)
      && node.arguments[0] && isEnvironment(node.arguments[0])) writes.push(node);

    if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
      const parent = node.parent;
      const target = (isPropertyAccessExpression(parent) || isElementAccessExpression(parent)) && parent.expression === node ? parent : node;
      if (isEnvAccess(node) && isRead(target)) reads.push(node);
      if (memberName(node) === 'PORT' && isRead(node) && isEnvironment(node.expression)) portReads.push(node);
    } else if (isBindingElement(node)) {
      if (bindsEnv(node)) reads.push(node);
      const from = bindingSource(node);
      if (bindingName(node) === 'PORT' && from && isEnvironment(from)) portReads.push(node);
    } else if (isImportSpecifier(node) && importsEnv(node)) {
      reads.push(node);
    }
    node.forEachChild(visit);
  }
  visit(source);
  return { reads, portReads, writes };
}

it('recognises environment reads and writes through globals, imports and aliases, and ignores unrelated objects', () => {
  const file = 'test/fixtures/settingsReads.ts';
  const api = new API();
  try {
    const project = api.updateSnapshot({ openFiles: [file] }).getDefaultProjectForFile(file)!;
    const { reads, portReads, writes } = scanSettings(project.program.getSourceFile(file)!, project.checker);
    expect(reads.map((node) => node.getText())).toEqual(['env', 'env as importedEnv', 'nodeProcess.env', 'process.env', 'env', 'host.env', 'alias.env', 'global.process.env', 'process.env', "global['process'].env", 'process.env']);
    expect(writes.map((node) => node.getText())).toEqual([
      "process.env.EXAMPLE = 'one'", 'delete process.env.EXAMPLE', "Object.assign(process.env, { EXAMPLE: 'two' })",
      "process['env'][key] = 'three'", "global.process.env.EXAMPLE = 'four'", "global['process'].env[key] ??= 'five'",
      "importedEnv[key] = 'six'", "Object['assign'](alias, { EXAMPLE: 'seven' })",
      "Object.assign((env as NodeJS.ProcessEnv), { EXAMPLE: 'one' })",
    ]);
    expect(portReads.map((node) => node.getText())).toEqual(['PORT: aliasedPort', 'env.PORT', "importedEnv['PORT']", 'env.PORT', 'alias.env.PORT']);
  } finally { api.close(); }
});

it('keeps environment writes outside config at zero and direct reads under a falling ceiling', () => {
  // A script that runs inside an agent's container reads that image's environment, not Hatchabot's settings:
  // the archive helper runs on the agent's own image with no -e (HB-1855, design S93), so its reads are not counted.
  const inContainers = new Set([join('src', 'providers', 'portableArchive.cjs')]);
  const files = sourceFiles('src').filter((file) => !file.startsWith(join('src', 'config') + sep) && !inContainers.has(file));
  const api = new API();
  let reads = 0;
  const migratedFolders = [
    join('src', 'orchestrator', 'health'), join('src', 'orchestrator', 'consult'),
    join('src', 'orchestrator', 'memory'), join('src', 'api', 'chat'),
    join('src', 'embedder'), join('src', 'orchestrator', 'channels'), join('src', 'orchestrator', 'coordination'),
    join('src', 'orchestrator', 'usage'), join('src', 'orchestrator', 'schedules'), join('src', 'secrets'),
    join('src', 'orchestrator', 'lifecycle'), join('src', 'orchestrator', 'reach'), join('src', 'orchestrator', 'machines'),
  ];
  const directReaders: string[] = [];
  const writes: string[] = [];
  const portFiles = new Set<string>();
  try {
    const snapshot = api.updateSnapshot({ openFiles: files });
    for (const file of files) {
      const project = snapshot.getDefaultProjectForFile(file);
      const parsed = project?.program.getSourceFile(file);
      if (!project || !parsed) throw new Error(`Could not inspect ${file}`);
      const result = scanSettings(parsed, project.checker);
      reads += result.reads.length;
      for (const write of result.writes) writes.push(`${file}: ${write.getText()}`);
      if (result.portReads.length) portFiles.add(file);
      if (result.reads.length && migratedFolders.some((folder) => file.startsWith(folder + sep))) directReaders.push(file);
    }
  } finally { api.close(); }

  expect.soft([...portFiles], 'Read PORT through the catalogue').toEqual([]);
  expect.soft(directReaders, 'Read settings in migrated folders through the catalogue').toEqual([]);
  expect.soft(writes, 'Set live settings through the reader').toEqual([]);
  const ceiling = 143;
  expect(reads).toBeLessThanOrEqual(ceiling);
  expect(reads, `Lower the ceiling to ${reads}`).toBe(ceiling);
});

/**
 * Each read outside src/config/ that skips the catalogue for a setting named in
 * `names`, as `file: NAME`, in source order: a property or element access by
 * that name (`env.NAME`, `env['NAME']`, env[`NAME`]), a binding of it
 * (`const { NAME } = env`), or a `readSetting('NAME', …)` call, which skips the
 * entry's parse and default. Read from the syntax tree, so comments and strings
 * are neither read nor able to hide code.
 */
function directReads(names: readonly string[]): string[] {
  const wanted = new Set(names);
  const files = sourceFiles('src').filter((f) => !f.startsWith(join('src', 'config') + sep)).sort();
  const found: string[] = [];
  const api = new API();
  try {
    const snapshot = api.updateSnapshot({ openFiles: files });
    for (const file of files) {
      const source = snapshot.getDefaultProjectForFile(file)?.program.getSourceFile(file);
      if (!source) throw new Error(`Could not inspect ${file}`);
      const visit = (node: Node): void => {
        let name: string | undefined;
        if (isPropertyAccessExpression(node)) name = node.name.text;
        else if (isElementAccessExpression(node)) {
          const key = node.argumentExpression;
          name = isStringLiteral(key) || isNoSubstitutionTemplateLiteral(key) ? key.text : undefined;
        } else if (isBindingElement(node)) name = bindingName(node);
        else if (isCallExpression(node) && node.arguments[0] && (isStringLiteral(node.arguments[0]) || isNoSubstitutionTemplateLiteral(node.arguments[0]))) {
          const callee = node.expression;
          if ((isIdentifier(callee) ? callee.text : memberName(callee)) === 'readSetting') name = node.arguments[0].text;
        }
        if (name && wanted.has(name)) found.push(`${file}: ${name}`);
        node.forEachChild(visit);
      };
      visit(source);
    }
  } finally { api.close(); }
  return found;
}

// Every writer of the settings file names the same one (src/config/envFile.ts `envFilePath`): a copy of the rule drifts (HB-1731).
it('decides where the settings file is in src/config/envFile.ts alone', () => {
  // reachRoutes.ts keeps its own copy until a change to that public-access guard takes it out (HB-1731, left).
  expect(directReads(['HATCHABOT_ENV_FILE'])).toEqual([`${join('src', 'api', 'machine', 'reachRoutes.ts')}: HATCHABOT_ENV_FILE`]);
});

// A setting with a typed entry is read through it: one default, one parse, a live value over the inherited one (HB-1731).
it('reads the settings that have a typed entry through the catalogue: the direct readers left are these, and only fall', () => {
  const typed = Object.values(envSettings).map((entry) => entry.name);
  const at = (...parts: string[]) => join('src', ...parts);
  expect(directReads(typed)).toEqual([
    `${at('api', 'principal.ts')}: HATCHABOT_ALLOW_OWNER_HEADER`,
    `${at('api', 'proxyListener.ts')}: HATCHABOT_EMBED_PORT`,
    `${at('api', 'publicAccess.ts')}: HATCHABOT_ALLOW_OWNER_HEADER`,
    `${at('api', 'signIn', 'auth.ts')}: HATCHABOT_ALLOWED_EMAILS`,
    `${at('api', 'signIn', 'auth.ts')}: HATCHABOT_ALLOWED_EMAILS`,
    `${at('api', 'signIn', 'auth.ts')}: HATCHABOT_ALLOWED_EMAILS`,
    `${at('api', 'signIn', 'identity.ts')}: HATCHABOT_ALLOWED_EMAILS`,
    `${at('doctor.ts')}: HATCHABOT_ALLOW_OWNER_HEADER`,
    `${at('doctor.ts')}: HATCHABOT_SECRET_KEY`,
    `${at('doctor.ts')}: HATCHABOT_SECRET_KEY`,
    `${at('orchestrator', 'backups', 'backupFiles.ts')}: HATCHABOT_SECRET_KEY`,
    `${at('orchestrator', 'backups', 'backupFiles.ts')}: HATCHABOT_SECRET_KEY`,
    `${at('orchestrator', 'backups', 'backupFiles.ts')}: HATCHABOT_SECRET_KEY`,
    `${at('orchestrator', 'provisioning', 'readiness.ts')}: HATCHABOT_READY_POLL_MS`,
  ]);
});

/** Every process the local Docker provider starts, and the `env` it is given. */
function providerStarts(source: SourceFile) {
  const starters = new Set(['spawn', 'execFile', 'execFileP']);
  const starts: Array<{ line: string; env: string | undefined }> = [];
  let clientEnv: { childEnv?: string; clientEnv?: string } = {};
  const visit = (node: Node): void => {
    if (isCallExpression(node) && isIdentifier(node.expression) && starters.has(node.expression.text)) {
      const options = [...node.arguments].reverse().find(isObjectLiteralExpression);
      const env = options?.properties.find((p) => isPropertyAssignment(p) && isIdentifier(p.name) && p.name.text === 'env');
      starts.push({ line: node.getText().split('\n')[0]!.trim(), env: env && isPropertyAssignment(env) ? env.initializer.getText() : undefined });
    }
    if (isMethodDeclaration(node) && isPrivateIdentifier(node.name) && node.name.text === '#withEnvFile') {
      const inner = (n: Node): void => {
        if (isVariableDeclaration(n) && isIdentifier(n.name) && (n.name.text === 'childEnv' || n.name.text === 'clientEnv')) {
          clientEnv = { ...clientEnv, [n.name.text]: n.initializer?.getText() };
        }
        n.forEachChild(inner);
      };
      inner(node);
    }
    node.forEachChild(visit);
  };
  visit(source);
  return { starts, clientEnv };
}

it('every docker client, ssh and helper the local Docker provider starts runs in the pinned settings, never this process\'s own environment, nor an agent\'s values (HB-1724, HB-1727, HB-1729)', () => {
  const files = ['localDockerProvider', 'dockerClient', 'dockerImages', 'dockerOpsJails']
    .map(name => `src/providers/${name}.ts`);
  const api = new API();
  try {
    const snapshot = api.updateSnapshot({ openFiles: files });
    const sources = files.map(file => providerStarts(snapshot.getDefaultProjectForFile(file)!.program.getSourceFile(file)!));
    const starts = sources.flatMap(source => source.starts);
    // The logs, the export, the panel relay, #runStdin, the tunnels and the helpers among them.
    expect(starts.length).toBeGreaterThanOrEqual(12);
    const pinned = ['serviceEnvironment()', 'childEnv ?? serviceEnvironment()'];
    expect(starts.filter((s) => !pinned.includes(s.env ?? '')), 'Pass env: serviceEnvironment(), or #withEnvFile\'s childEnv').toEqual([]);
    // #withEnvFile gives the client no environment of its own: a value with a line break rides in its env file (HB-1729).
    for (const source of sources) expect(source.clientEnv).toEqual({});
  } finally { api.close(); }
});
