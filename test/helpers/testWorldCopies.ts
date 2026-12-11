import { dirname, resolve } from 'node:path';
import * as ts from 'typescript/unstable/ast';
import { API, type Checker, type Symbol } from 'typescript/unstable/sync';
import { sourceFiles } from './importCycles.js';

type Counts = { directRouteRegistrations: number; secretStoreStandIns: number; mapBackedSecretStores: number };

function visit(node: ts.Node, fn: (node: ts.Node) => void) {
  fn(node);
  node.forEachChild((child) => visit(child, fn));
}

function nameOf(node: ts.Node | undefined): string | undefined {
  if (node && (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteral(node))) return node.text;
  return undefined;
}

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isAsExpression(node)
    || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) {
    node = node.expression;
  }
  return node;
}

function memberOf(node: ts.Expression) {
  if (ts.isPropertyAccessExpression(node)) return { receiver: node.expression, name: node.name.text };
  if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
    return { receiver: node.expression, name: node.argumentExpression.text };
  }
  return undefined;
}

/** Find the module in either a single import or a fixed list of parallel imports. */
function destructuredValue(element: ts.BindingElement): ts.Expression | undefined {
  const owner = element.parent.parent;
  if (ts.isVariableDeclaration(owner)) return owner.initializer;
  if (!ts.isBindingElement(owner) || !ts.isArrayBindingPattern(owner.parent)) return undefined;
  const pattern = owner.parent;
  const variable = pattern.parent;
  if (!ts.isVariableDeclaration(variable) || !variable.initializer) return undefined;
  let value = unwrap(variable.initializer);
  if (ts.isCallExpression(value)) {
    const member = memberOf(value.expression);
    const argument = value.arguments[0];
    if (member?.name !== 'all' || nameOf(member.receiver) !== 'Promise' || !argument) return undefined;
    value = unwrap(argument);
  }
  if (ts.isArrayLiteralExpression(value)) return value.elements[pattern.elements.indexOf(owner)];
  return undefined;
}

function countRegistrations(source: ts.SourceFile, checker: Checker, routes: string, calls: ts.CallExpression[]): number {
  const isRouteModule = (specifier: ts.Node | undefined) =>
    specifier !== undefined && ts.isStringLiteral(specifier)
    && resolve(dirname(source.fileName), specifier.text).replace(/\.[cm]?[jt]s$/, '') === routes;
  const loadsRoutes = (call: ts.CallExpression) =>
    (call.expression.kind === ts.SyntaxKind.ImportKeyword || nameOf(call.expression) === 'require')
    && isRouteModule(call.arguments[0]);
  if (!source.imports.some(isRouteModule) && !calls.some(loadsRoutes)) return 0;

  const candidates = calls.map((call) => unwrap(call.expression));
  const identifiers = candidates.filter(ts.isIdentifier);
  const symbols = new Map(identifiers.map((identifier, index) => [identifier, index] as const));
  const bindings = checker.getSymbolAtLocation(identifiers);
  const symbolFor = (node: ts.Identifier) => {
    const index = symbols.get(node);
    return index === undefined ? checker.getSymbolAtLocation(node) : bindings[index];
  };

  // A binding can hold the module or the exported function. The compiler gives
  // each scope its own symbol, including nested imports with the same name.
  type RouteBinding = 'module' | 'registerRoutes' | undefined;
  const resolved = new Map<Symbol, RouteBinding>();
  function bindingOf(node: ts.Expression): RouteBinding {
    const expression = unwrap(node);
    const member = memberOf(expression);
    if (member?.name === 'registerRoutes' && bindingOf(member.receiver) === 'module') return 'registerRoutes';
    if (ts.isCallExpression(expression) && loadsRoutes(expression)) return 'module';
    if (!ts.isIdentifier(expression)) return undefined;

    const symbol = symbolFor(expression);
    if (!symbol) return undefined;
    if (resolved.has(symbol)) return resolved.get(symbol);
    // Stop if following an initializer comes back to the same binding.
    resolved.set(symbol, undefined);
    const declaration = symbol.declarations[0]?.resolve();
    const binding = declaration && declarationBinding(declaration);
    resolved.set(symbol, binding);
    return binding;
  }

  function declarationBinding(declaration: ts.Node): RouteBinding {
    if (ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration)) {
      let parent = declaration.parent;
      while (parent && !ts.isImportDeclaration(parent)) parent = parent.parent;
      if (!parent || !isRouteModule(parent.moduleSpecifier)) return undefined;
      if (ts.isNamespaceImport(declaration)) return 'module';
      if (!declaration.isTypeOnly && nameOf(declaration.propertyName ?? declaration.name) === 'registerRoutes') return 'registerRoutes';
    }
    if (ts.isVariableDeclaration(declaration) && declaration.initializer) return bindingOf(declaration.initializer);
    if (ts.isBindingElement(declaration) && nameOf(declaration.propertyName ?? declaration.name) === 'registerRoutes') {
      const value = destructuredValue(declaration);
      if (value && bindingOf(value) === 'module') return 'registerRoutes';
    }
    return undefined;
  }

  return candidates.filter((candidate) => bindingOf(candidate) === 'registerRoutes').length;
}

/** A `new Map`, or a value that falls back to one (`given ?? new Map()`, `a ? b : new Map()`). */
function isMapCreation(node: ts.Expression | undefined): boolean {
  if (!node) return false;
  const expression = unwrap(node);
  if (ts.isBinaryExpression(expression)) {
    const op = expression.operatorToken.kind;
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) return isMapCreation(expression.left) || isMapCreation(expression.right);
  }
  if (ts.isConditionalExpression(expression)) return isMapCreation(expression.whenTrue) || isMapCreation(expression.whenFalse);
  return ts.isNewExpression(expression) && nameOf(expression.expression) === 'Map';
}

const isMapType = (type: ts.TypeNode | undefined) => !!type && ts.isTypeReferenceNode(type) && nameOf(type.typeName) === 'Map';

/** A variable, parameter or field declared as a Map: made with `new Map`, or typed `Map<…>`. */
function declaresMap(node: ts.Node | undefined): boolean {
  if (!node) return false;
  if (ts.isVariableDeclaration(node) || ts.isParameterDeclaration(node) || ts.isPropertyDeclaration(node)) {
    return isMapType(node.type) || isMapCreation(node.initializer);
  }
  return false;
}

/** The declaration `name` has where `from` stands: the nearest enclosing block or file that declares it. */
function declarationInScope(from: ts.Node, name: string): ts.Node | undefined {
  for (let scope: ts.Node | undefined = from.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (ts.isFunctionDeclaration(statement) && nameOf(statement.name) === name) return statement;
      if (ts.isVariableStatement(statement)) {
        const found = statement.declarationList.declarations.find((d) => nameOf(d.name) === name);
        if (found) return found;
      }
    }
  }
  return undefined;
}

/**
 * A store whose `get` reads a Map of its own: a copy of MemSecrets, however its map is given it (a field
 * made or typed as one, a field its constructor sets, a parameter property, a variable or parameter the
 * store closes over, a `get` written as shorthand for a function that reads one).
 */
function isMapBackedSecretStore(node: ts.ClassLikeDeclaration | ts.ObjectLiteralExpression, checker: Checker): boolean {
  if (!isSecretStoreStandIn(node)) return false;
  const members = ts.isObjectLiteralExpression(node) ? node.properties : node.members;
  const member = (name: string): ts.Node | undefined => members.find((m) => 'name' in m && nameOf(m.name as ts.Node) === name);
  const constructor = ts.isObjectLiteralExpression(node) ? undefined : node.members.find(ts.isConstructorDeclaration);
  const fieldIsMap = (field: string): boolean => {
    if (declaresMap(member(field))) return true;
    if (!constructor) return false;
    if (constructor.parameters.some((p) => nameOf(p.name) === field && declaresMap(p))) return true;
    let assigned = false;
    if (constructor.body) visit(constructor.body, (child) => {
      if (assigned || !ts.isBinaryExpression(child) || child.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
      const target = memberOf(child.left);
      assigned = target?.receiver.kind === ts.SyntaxKind.ThisKeyword && target.name === field && isMapCreation(child.right);
    });
    return assigned;
  };
  const identifierIsMap = (identifier: ts.Identifier): boolean => {
    const declaration = checker.getSymbolAtLocation(identifier)?.valueDeclaration?.resolve();
    return declaresMap(declaration) || declaresMap(declarationInScope(identifier, identifier.text));
  };

  // `get` itself, or the function a shorthand `get` (or `get: read`) names.
  let get: ts.Node | undefined = member('get');
  if (get && (ts.isShorthandPropertyAssignment(get) || (ts.isPropertyAssignment(get) && ts.isIdentifier(get.initializer)))) {
    const named = ts.isShorthandPropertyAssignment(get) ? nameOf(get.name) : nameOf((get as ts.PropertyAssignment).initializer);
    get = named === undefined ? undefined : declarationInScope(node, named);
  }
  if (!get) return false;
  let readsMap = false;
  visit(get, (child) => {
    if (readsMap || !ts.isCallExpression(child)) return;
    const method = memberOf(child.expression);
    if (method?.name !== 'get') return;
    const receiver = unwrap(method.receiver);
    const field = memberOf(receiver);
    if (field?.receiver.kind === ts.SyntaxKind.ThisKeyword) readsMap = fieldIsMap(field.name);
    else if (ts.isIdentifier(receiver)) readsMap = identifierIsMap(receiver);
  });
  return readsMap;
}

/**
 * A secret store a test made for itself: a class or an object literal with `put`, `get` and `delete`,
 * whatever backs them (a Map in a field, one its constructor or a parameter gives it, a constant
 * answer, nothing at all). The shape alone counts, so a copy of MemSecrets counts however it is written.
 */
function isSecretStoreStandIn(node: ts.ClassLikeDeclaration | ts.ObjectLiteralExpression): boolean {
  const members = ts.isObjectLiteralExpression(node) ? node.properties : node.members;
  const names = new Set<string | undefined>();
  for (const member of members) {
    if (ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member)
      || ts.isPropertyAssignment(member) || ts.isShorthandPropertyAssignment(member)) {
      names.add(nameOf(member.name));
    }
  }
  return names.has('put') && names.has('get') && names.has('delete');
}

/** The test world's builder: its routes and its secret store in memory, the one MemSecrets (HB-1675). */
export const TEST_WORLD_FILES = ['test/helpers/testWorld.ts', 'test/helpers/memSecrets.ts'];

/** Scan the original source so transformed or shadowed bindings keep their own meaning. */
export function countTestWorldCopies(root = '.'): Array<{ file: string } & Counts> {
  const builder = new Set(TEST_WORLD_FILES.map((file) => resolve(root, file)));
  const files = sourceFiles(resolve(root, 'test')).filter((file) => !builder.has(file));
  const api = new API();
  try {
    const snapshot = api.updateSnapshot({ openFiles: files });
    return files.map((file) => {
      const project = snapshot.getDefaultProjectForFile(file);
      const source = project?.program.getSourceFile(file);
      if (!project || !source) throw new Error(`TypeScript could not parse ${file}`);
      const calls: ts.CallExpression[] = [];
      let secretStoreStandIns = 0, mapBackedSecretStores = 0;
      visit(source, (node) => {
        if (ts.isCallExpression(node)) calls.push(node);
        if (ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isObjectLiteralExpression(node)) {
          if (isSecretStoreStandIn(node)) secretStoreStandIns++;
          if (isMapBackedSecretStore(node, project.checker)) mapBackedSecretStores++;
        }
      });
      return {
        file,
        directRouteRegistrations: countRegistrations(source, project.checker, resolve(root, 'src/api/routes'), calls),
        secretStoreStandIns,
        mapBackedSecretStores,
      };
    });
  } finally {
    api.close();
  }
}
