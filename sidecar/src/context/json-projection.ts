// Paths are data, never expressions. A quoted bracket key can address keys
// with dots or brackets, including a key on an object inside a root array.
const ARRAY = Symbol("array")
type Segment = string | typeof ARRAY

function parsePath(path: string): Segment[] {
  const segments: Segment[] = []
  const next = /(?:^|\.)([a-zA-Z_$][\w$-]*)|\[\]|\[("(?:[^"\\]|\\.)*")\]/y
  while (next.lastIndex < path.length) {
    const match = next.exec(path)
    if (!match || (!segments.length && match[0].startsWith(".")) || segments.length >= 32)
      throw new Error("Invalid result field path")
    if (match[2]) {
      try {
        segments.push(JSON.parse(match[2]) as string)
      } catch {
        throw new Error("Invalid result field path")
      }
    } else {
      segments.push(match[1] ?? ARRAY)
    }
  }
  if (!segments.length) throw new Error("Invalid result field path")
  return segments
}

/** Traverse only bounded containers. Excessive input drops the optional outline. */
export function jsonOutline(value: unknown): string[] {
  const weights = new Map<string, number>()
  let remaining = 100_000
  function walk(node: unknown, path: string, depth: number): void {
    if (--remaining < 0 || weights.size > 4096) return
    if (depth < 4 && node && typeof node === "object") {
      if (Array.isArray(node) && node.length) {
        for (const item of node) {
          walk(item, path + "[]", depth + 1)
          if (remaining < 0 || weights.size > 4096) return
        }
        return
      }
      const keys = Object.keys(node)
      if (keys.length) {
        for (const key of keys) {
          const subpath = /^[a-zA-Z_$][\w$-]*$/.test(key)
            ? (path ? "." : "") + key
            : "[" + JSON.stringify(key) + "]"
          if (path.length + subpath.length <= 120)
            walk((node as Record<string, unknown>)[key], path + subpath, depth + 1)
          if (remaining < 0 || weights.size > 4096) return
        }
        return
      }
    }
    if (path && path.length <= 120)
      weights.set(path, (weights.get(path) ?? 0) + Buffer.byteLength(JSON.stringify(node)))
  }
  walk(value, "", 0)
  if (remaining < 0 || weights.size > 4096) return []
  const paths = [...weights]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([path]) => path)
  while (Buffer.byteLength(JSON.stringify(paths)) > 3072) paths.pop()
  return paths
}

interface Selection {
  children: Map<Segment, Selection>
  paths?: string[]
}

/** Combine the requested paths before walking so fields share one row and array cap. */
export function projectJson(value: unknown, fields: string[], maxItems?: number) {
  const root: Selection = { children: new Map() }
  const missing = new Set(fields)
  for (const path of missing) {
    let branch = root
    for (const segment of parsePath(path)) {
      const child: Selection = branch.children.get(segment) ?? { children: new Map() }
      branch.children.set(segment, child)
      branch = child
    }
    // Dotted and quoted spellings can resolve to the same leaf.
    branch.paths ??= []
    branch.paths.push(path)
  }
  let truncated = 0
  function walk(node: unknown, sel: Selection | undefined, all: boolean, depth: number): unknown {
    if (depth > 64) throw new Error("Result nesting exceeds projection limit")
    if (sel?.paths) {
      for (const path of sel.paths) missing.delete(path)
      all = true
    }
    if (all && !maxItems && !sel?.children.size) return node
    if (!node || typeof node !== "object") return all ? node : null
    if (Array.isArray(node)) {
      const child = sel?.children.get(ARRAY)
      if (!all && !child) return []
      if (maxItems && node.length > maxItems) truncated++
      return node.slice(0, maxItems).map((item) => walk(item, child, all, depth + 1))
    }
    const result = []
    for (const [name, item] of Object.entries(node)) {
      const child = sel?.children.get(name)
      if (all || child) result.push([name, walk(item, child, all, depth + 1)])
    }
    return Object.fromEntries(result)
  }
  const projected = walk(value, root, !fields.length, 0)
  return { value: projected, missing_fields: [...missing], truncated_arrays: truncated }
}
