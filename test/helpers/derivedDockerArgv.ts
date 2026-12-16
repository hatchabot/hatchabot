import { join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';

/** Trace the whole argv passed to spawn in derivedBuild, including through its private
 * step(args) executor. Unknown builders and an executor handed to another caller need
 * review too. Individual image names, label values and script text are inputs. */
export function derivedDockerArgvOrigins(root: string): string[] {
  const providers = resolve(root, 'src/providers');
  const file = join(providers, 'derivedBuild.ts');
  const api = new API();
  try {
    const project = api.updateSnapshot({ openFiles: [file] }).getDefaultProjectForFile(file);
    const source = project?.program.getSourceFile(file);
    if (!project || !source) throw new Error('Could not open ' + file);
    const { checker } = project;
    const hits: string[] = [];
    function report(node: ts.Node) {
      hits.push(relative(root, node.getSourceFile().fileName) + ': ' + node.getText());
    }
    function* usesOf(name: ts.Identifier) {
      const symbol = checker.getSymbolAtLocation(name);
      if (!symbol) throw new Error('Unresolved binding ' + name.getText());
      for (const ref of checker.getReferencesToSymbolInFile(name.getSourceFile().fileName, symbol)) {
        const use = ref.resolve()!;
        if (use.pos !== name.pos) yield use;
      }
    }
    function callsOf(name: ts.Identifier, argument: number, visit: (arg: ts.Expression) => void) {
      for (const use of usesOf(name)) {
        const call = use.parent;
        if (ts.isCallExpression(call) && call.expression === use && call.arguments[argument]) visit(call.arguments[argument]);
        else report(use);
      }
    }

    function trace(node: ts.Expression, seen = new Set<ts.Node>()): void {
      if (seen.has(node) || !node.getSourceFile().fileName.startsWith(providers + sep)) return report(node);
      const next = (arg: ts.Expression) => trace(arg, new Set(seen).add(node));
      if (ts.isArrayLiteralExpression(node)) {
        for (const element of node.elements) {
          if (ts.isSpreadElement(element)) next(element.expression);
        }
        return;
      }
      if (ts.isIdentifier(node)) {
        const decl = checker.getSymbolAtLocation(node)?.valueDeclaration?.resolve();
        if (decl && (ts.isVariableDeclaration(decl) || ts.isParameterDeclaration(decl)) && ts.isIdentifier(decl.name)) {
          // Trace replacement lists. Another use could mutate the array or pass
          // it to a writer, so require review when we cannot account for it.
          for (const use of usesOf(decl.name)) {
            if (use.pos === node.pos) continue;
            const write = use.parent;
            if (ts.isBinaryExpression(write) && write.left === use && write.operatorToken.kind === ts.SyntaxKind.EqualsToken) next(write.right);
            else report(use);
          }
        }
        if (decl && ts.isVariableDeclaration(decl) && decl.initializer) return next(decl.initializer);
        if (decl && ts.isParameterDeclaration(decl) && ts.isArrowFunction(decl.parent)) {
          const fn = decl.parent;
          const binding = fn.parent;
          if (ts.isVariableDeclaration(binding) && ts.isIdentifier(binding.name)) {
            return callsOf(binding.name, fn.parameters.indexOf(decl), next);
          }
        }
      }
      if (ts.isCallExpression(node)) {
        let fn: ts.Node | undefined = checker.getResolvedSignature(node)?.declaration?.resolve();
        // Array.flatMap emits the lists returned by its mapper (the build labels).
        if (fn && ts.isMethodSignatureDeclaration(fn) && fn.name.getText() === 'flatMap' &&
            fn.getSourceFile().fileName.endsWith('/lib.es2019.array.d.ts')) fn = node.arguments[0];
        if (fn && (ts.isArrowFunction(fn) || ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.body) {
          if (!fn.getSourceFile().fileName.startsWith(providers + sep)) return report(fn);
          if (!ts.isBlock(fn.body)) return next(fn.body);
          let returns = 0;
          function visit(child: ts.Node) {
            if (ts.isFunctionLikeDeclaration(child)) return;
            if (ts.isReturnStatement(child) && child.expression) { returns++; next(child.expression); }
            else child.forEachChild(visit);
          }
          visit(fn.body);
          if (returns) return;
        }
      }
      report(node);
    }

    const childProcess = source.statements.filter(ts.isImportDeclaration).find(decl =>
      ts.isStringLiteral(decl.moduleSpecifier) && decl.moduleSpecifier.text === 'node:child_process');
    const bindings = childProcess?.importClause?.namedBindings;
    const spawn = bindings && ts.isNamedImports(bindings) && bindings.elements.find(binding =>
      (binding.propertyName ?? binding.name).text === 'spawn');
    if (!spawn) throw new Error('Missing Docker process executor in ' + file);
    callsOf(spawn.name, 1, trace);
    return hits;
  } finally {
    api.close();
  }
}
