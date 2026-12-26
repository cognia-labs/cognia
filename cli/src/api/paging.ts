/**
 * How a command pages, read out of its own schemas.
 *
 * One rule for every place that needs the answer: `--all`, a command a live
 * Host described, and the contract gate (`scripts/build/gen-companion-api.mjs`
 * imports this file), which refuses a `page-token` declaration no plan can be
 * derived for. Dependency-free and erasable TypeScript, so Node runs it as is.
 */

/** How `--all` follows one command's pages. */
export interface PaginationPlan {
  /** The request field the continuation goes back in. */
  request: "pageToken" | "cursor"
  /** The result field carrying the next continuation. */
  continuation: "nextPageToken" | "nextCursor"
  /** The array each page adds to. */
  list: string
}

interface PagedSchemas {
  inputSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown>
}

type Schema = Record<string, unknown>

const CONVENTIONS = [
  { request: "pageToken", continuation: "nextPageToken" },
  { request: "cursor", continuation: "nextCursor" },
] as const

function isSchema(value: unknown): value is Schema {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Follow a schema's `#/$defs/<name>` reference within its own document. */
export function resolveLocal(schema: unknown, root: Schema): Schema {
  let current = schema
  for (let hops = 0; hops < 16 && isSchema(current); hops++) {
    if (typeof current.$ref !== "string") return current
    const name = /^#\/\$defs\/([^/]+)$/.exec(current.$ref)?.[1]
    current = name && isSchema(root.$defs) ? root.$defs[name] : undefined
  }
  return {}
}

function propertiesOf(schema: Schema): Schema {
  return isSchema(schema.properties) ? schema.properties : {}
}

/** The result's alternative shapes: a page, and what a refusal answers instead. */
function resultShapes(schema: unknown, root: Schema): Schema[] {
  const resolved = resolveLocal(schema, root)
  const branches = resolved.oneOf ?? resolved.anyOf
  return Array.isArray(branches)
    ? branches.flatMap((branch) => resultShapes(branch, root))
    : [propertiesOf(resolved)]
}

/**
 * The page convention a command's schemas declare, or null when it has none
 * `--all` can follow: `pageToken` → `nextPageToken` (the Page shape of
 * ADR-0175) or `cursor` → `nextCursor` (with `hasMore`), the two the Rust
 * wrapper follows too. Decided from the contract before anything is sent, so a
 * command that cannot be paged is refused instead of run once and then refused.
 */
export function paginationPlan(command: PagedSchemas): PaginationPlan | null {
  const input = command.inputSchema ?? {}
  const output = command.outputSchema ?? {}
  const fields = propertiesOf(resolveLocal(input, input))
  const shapes = resultShapes(output, output)
  for (const convention of CONVENTIONS) {
    if (!(convention.request in fields)) continue
    const pages = shapes.filter((shape) => convention.continuation in shape)
    if (pages.length !== 1) continue
    const arrays = Object.entries(pages[0]!)
      .filter(([, schema]) => resolveLocal(schema, output).type === "array")
      .map(([name]) => name)
    const list = arrays.includes("items") ? "items" : arrays.length === 1 ? arrays[0] : undefined
    if (list) return { ...convention, list }
  }
  return null
}
