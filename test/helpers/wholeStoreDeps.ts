import {
  isClassDeclaration, isIdentifier, isParameterDeclaration, isPropertyDeclaration,
  isPropertySignatureDeclaration, isStringLiteral, isVariableDeclaration, type Node, type TypeNode,
} from 'typescript/unstable/ast';
import { API, TypeFlags } from 'typescript/unstable/sync';

/** Resolve each annotated "store" against the Store class in the same compiler project. */
export function countWholeStoreDeps(files: string[]): number {
  const api = new API();
  try {
    const config = 'tsconfig.json';
    const project = api.updateSnapshot({ openProjects: [config] }).getProject(config);
    if (!project) throw new Error('TypeScript could not open ' + config);
    const { checker, program } = project;
    const storeFile = program.getSourceFile('src/store/store.ts');
    const storeName = storeFile?.statements.filter(isClassDeclaration).find(c => c.name?.text === 'Store')?.name;
    const symbol = storeName && checker.getSymbolAtLocation(storeName);
    if (!symbol) throw new Error('TypeScript could not resolve the Store class');
    const whole = checker.getDeclaredTypeOfSymbol(symbol);

    const annotations: TypeNode[] = [];
    function visit(node: Node): void {
      if ((isParameterDeclaration(node) || isPropertySignatureDeclaration(node) || isPropertyDeclaration(node) || isVariableDeclaration(node))
          && node.type && (isIdentifier(node.name) || isStringLiteral(node.name)) && node.name.text === 'store') {
        annotations.push(node.type);
      }
      node.forEachChild(visit);
    }
    for (const file of files) {
      const source = program.getSourceFile(file);
      if (!source) throw new Error('TypeScript could not open ' + file);
      visit(source);
    }
    return checker.getTypeAtLocation(annotations).filter((type, i) => {
      if (!type || type.isErrorType()) throw new Error('Unresolved store annotation: ' + annotations[i]!.getText());
      if (type.id === whole.id) return true;
      const value = checker.getNonNullableType(type);
      return value && !(value.flags & (TypeFlags.Any | TypeFlags.Never)) && checker.isTypeAssignableTo(value, whole);
    }).length;
  } finally {
    api.close();
  }
}
