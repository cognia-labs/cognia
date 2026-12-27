/**
 * Check that a built Worker entry is one self-contained file.
 *
 * A version carries the entry and its assets, and wrangler sends the entry with
 * `--no-bundle`. An entry that still imports a neighbouring file built fine,
 * became a `ready` version, and was only refused by Cloudflare at upload.
 */

type Node = { type?: unknown } & Record<string, unknown>

function isNode(value: unknown): value is Node {
  return !!value && typeof value === "object" && typeof (value as Node).type === "string"
}

function specifier(node: Node): string | undefined {
  if (
    node.type === "ImportDeclaration" ||
    node.type === "ExportNamedDeclaration" ||
    node.type === "ExportAllDeclaration" ||
    node.type === "ImportExpression"
  ) {
    const source = node.source
    if (isNode(source) && typeof source.value === "string") return source.value
  }
  return undefined
}

/** Relative or absolute file specifiers the module still imports, in source order. */
export async function unbundledImports(source: string): Promise<string[]> {
  const { parse } = await import("@babel/parser")
  let program: unknown
  try {
    program = parse(source, { sourceType: "module", errorRecovery: true }).program
  } catch {
    // Not something this can judge. Cloudflare will, with its own message.
    return []
  }
  const found = new Set<string>()
  const pending: unknown[] = [program]
  while (pending.length > 0) {
    const value = pending.pop()
    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index -= 1) pending.push(value[index])
      continue
    }
    if (!isNode(value)) continue
    const target = specifier(value)
    if (target && /^\.{0,2}\//.test(target)) found.add(target)
    const children = Object.entries(value).filter(([key]) => key !== "loc" && key !== "errors")
    for (let index = children.length - 1; index >= 0; index -= 1) pending.push(children[index][1])
  }
  return [...found]
}

export async function assertSelfContainedWorker(entry: string, bytes: Uint8Array): Promise<void> {
  const imports = await unbundledImports(new TextDecoder().decode(bytes))
  if (imports.length > 0) {
    throw new Error(
      `${entry} still imports ${imports.join(", ")}. A Site publishes one Worker file, so have the build bundle those imports into it.`
    )
  }
}
