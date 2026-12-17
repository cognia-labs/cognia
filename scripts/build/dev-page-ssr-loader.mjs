import ts from "typescript"

// The main development layout renders AccountLoading for the server pass.
// Secondary windows use their own transparent loading state until hydration.
// Mirror that boundary in Next's separate SSR entry for each client page.
// Preserve the page's resource identity for Flight, and leave server pages,
// unrelated named exports and the full browser implementation to Next.
export default function devPageSsrLoader(source) {
  const { statements } = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest)
  const first = statements[0]
  if (
    !first ||
    !ts.isExpressionStatement(first) ||
    !ts.isStringLiteral(first.expression) ||
    first.expression.text !== "use client"
  ) {
    return source
  }
  const exports = statements.filter(
    (node) =>
      ts.isExportDeclaration(node) ||
      ts.isExportAssignment(node) ||
      (ts.canHaveModifiers(node) &&
        ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))
  )
  if (exports.length !== 1 || !ts.isFunctionDeclaration(exports[0])) return source
  const resource = this?.resourcePath?.replaceAll("\\", "/") ?? ""
  if (
    resource.endsWith("/components/providers/lightweight-providers.tsx") &&
    exports[0].name?.text === "LightweightProviders"
  ) {
    return 'export { default as LightweightProviders } from "@/app/(window)/loading"'
  }
  if (!exports[0].modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
    return source
  }
  if (resource.includes("/app/(window)/")) {
    return 'export { default } from "@/app/(window)/loading"'
  }
  return 'export { AccountLoading as default } from "@/app/(app)/app-frame.dev"'
}
