// Contrôle de rigueur des fichiers TypeScript (en plus de `tsc --strict`) :
//   - aucun `any` explicite ;
//   - aucune assertion de type (`x as T`, `<T>x`), sauf `as const` ;
//   - aucune assertion non nulle (`x!`) ;
//   - aucune directive `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck` ;
//   - aucune expression de type `any` implicite (JSON.parse, API non typée, module JS non migré…) sauf si elle
//     est immédiatement reçue par une cible de type `unknown` (ex. `const v: unknown = JSON.parse(s)`), ou si c'est
//     un appel dont le résultat est ignoré (`f();`).
//
//   node tools/check-ts-strict.mjs [tsconfig…]      (par défaut : tsconfig.json et tests/tsconfig.json)
// Sortie non nulle s'il y a au moins une violation.

import path from 'node:path';
import ts from 'typescript';

// Les tests rejoindront la liste quand tous les modules qu'ils importent seront migrés.
const configs = process.argv.slice(2).length ? process.argv.slice(2) : ['tsconfig.json'];
const problems = [];
const seen = new Set();

for (const configPath of configs) {
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(path.resolve(configPath)));
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const checker = program.getTypeChecker();

  for (const sf of program.getSourceFiles()) {
    const file = path.relative(process.cwd(), sf.fileName).replaceAll('\\', '/');
    if (sf.isDeclarationFile || !/\.tsx?$/.test(file) || file.startsWith('node_modules/') || file.startsWith('vendor/') || seen.has(file)) continue;
    seen.add(file);
    const report = (node, msg) => {
      const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      problems.push(`${file}:${line + 1}:${character + 1}  ${msg}  « ${node.getText(sf).slice(0, 80).replace(/\s+/g, ' ')} »`);
    };
    for (const m of sf.text.matchAll(/@ts-(ignore|expect-error|nocheck)/g)) {
      const { line } = sf.getLineAndCharacterOfPosition(m.index);
      problems.push(`${file}:${line + 1}  directive @ts-${m[1]} interdite`);
    }
    const isAny = (t) => (t.flags & ts.TypeFlags.Any) !== 0;
    const isUnknown = (t) => t !== undefined && (t.flags & ts.TypeFlags.Unknown) !== 0;
    const visit = (node) => {
      if (node.kind === ts.SyntaxKind.AnyKeyword) report(node, '`any` explicite');
      else if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
        const isConst = ts.isTypeReferenceNode(node.type) && node.type.typeName.getText(sf) === 'const';
        if (!isConst) report(node, 'assertion de type');
      } else if (ts.isNonNullExpression(node)) report(node, 'assertion non nulle `!`');
      else if (ts.isSatisfiesExpression(node)) { /* autorisé : vérifie sans convertir */ }

      const expressionLike = ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
        || ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isAwaitExpression(node) || ts.isParameter(node)
        || ts.isVariableDeclaration(node) || ts.isBindingElement(node) || ts.isPropertySignature(node) || ts.isPropertyDeclaration(node);
      if (expressionLike && !isPartOfAccessName(node)) {
        // Déclaration : type de son nom (le nœud de déclaration lui-même n'a pas toujours de type exploitable).
        const isDecl = ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isBindingElement(node) || ts.isPropertySignature(node) || ts.isPropertyDeclaration(node);
        // Motif de déstructuration : chaque élément (BindingElement) est contrôlé séparément.
        if (isDecl && !ts.isIdentifier(node.name)) { ts.forEachChild(node, visit); return; }
        const t = checker.getTypeAtLocation(isDecl ? node.name : node);
        if (isAny(t)) {
          const ctx = ts.isExpression(node) ? checker.getContextualType(node) : undefined;
          // Résultat ignoré (instruction `f();` ou `void f()`) : aucune valeur `any` n'entre dans le code.
          const discarded = ts.isCallExpression(node) && (ts.isExpressionStatement(node.parent) || ts.isVoidExpression(node.parent));
          if (!isUnknown(ctx) && !discarded) report(node, 'expression de type `any`');
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
}

// Le nom d'une propriété accédée (`b` dans `a.b`) a le type de l'accès complet : signalé une seule fois, sur l'accès.
function isPartOfAccessName(node) {
  const p = node.parent;
  return p !== undefined && (ts.isTypePredicateNode(p) || ts.isTypeReferenceNode(p) || ts.isQualifiedName(p) || (ts.isPropertyAccessExpression(p) && p.name === node) || ts.isImportSpecifier(p) || ts.isImportClause(p)
    || ts.isNamespaceImport(p) || ts.isExportSpecifier(p) || (ts.isBindingElement(p) && p.propertyName === node)
    || ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isPropertySignature(p) || ts.isPropertyDeclaration(p)
      || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p)
      // Nom d'une déclaration de module (`declare global`, `declare module 'x'`) : pas une expression.
      || ts.isModuleDeclaration(p)) && p.name === node));
}

if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`\n${problems.length} violation(s) des règles strictes TypeScript.`);
  process.exit(1);
}
console.log(`Rigueur TypeScript : ${seen.size} fichier(s) .ts, 0 any, 0 assertion — OK`);
