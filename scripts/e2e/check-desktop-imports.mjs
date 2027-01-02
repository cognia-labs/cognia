import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

function checkChunk(path, name) {
  const program = ts.createProgram([path], {
    allowJs: true,
    noLib: true,
    noResolve: true,
    types: [],
  })
  const checker = program.getTypeChecker()
  function visit(node) {
    let specifier
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      specifier = node.arguments[0]
      if (specifier && ts.isIdentifier(specifier)) {
        const declaration = checker.getSymbolAtLocation(specifier)?.valueDeclaration
        if (declaration && ts.isVariableDeclaration(declaration))
          specifier = declaration.initializer
      }
    }
    if (
      specifier &&
      ts.isStringLiteralLike(specifier) &&
      specifier.text.startsWith("@tauri-apps/")
    ) {
      throw new Error(`${name} contains an unbundled import of ${specifier.text}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(program.getSourceFile(path))
}

export function checkDesktopImports(root) {
  const dir = join(root, "_next/static/chunks")
  const chunks = readdirSync(dir, { recursive: true }).filter((name) => name.endsWith(".js"))
  if (!chunks.length) throw new Error(`No JavaScript chunks under ${dir}`)
  for (const name of chunks) {
    const path = join(dir, name)
    if (readFileSync(path).includes("@tauri-apps/")) checkChunk(path, name)
  }
  return chunks.length
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(`[desktop-imports] checked ${checkDesktopImports(process.argv[2] ?? "out")} chunks`)
}
