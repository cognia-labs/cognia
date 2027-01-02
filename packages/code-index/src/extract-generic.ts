// Python and Rust extraction.
//
// Symbols come from the language's descriptor (`languages/`). Calls are linked
// where the file itself settles them: a name its scopes declare, or one an
// import brings in. Everything else is kept by name, as a relation nobody has
// confirmed. The coverage of these languages is partial (`PARTIAL_LANGUAGES`):
// receivers have no types here, and neither do re-exports.

import path from "node:path"

import { cleanDocstring, commentAbove } from "./docstring.ts"
import {
  fileNode,
  lineCount,
  NodeIds,
  type ExtractedFile,
  type ExtractedLink,
  type ExtractedNode,
  type ExtractedRelation,
  type RelationKind,
} from "./model.ts"
import type { Callee, LanguageDescriptor, SymbolModifiers, TreeNode } from "./languages/index.ts"

interface Place {
  /** The enclosing symbol. */
  container: number
  prefix: string
  /** The nearest class, or the methods of the `impl` block, that `self` is. */
  self: Self | null
  /** Names bound by the functions around, innermost first. */
  locals: readonly ReadonlySet<string>[]
}

/** What `self.f()` can be: a class's own methods, or those of one `impl` block. */
interface Self {
  methods: Map<string, number>
  bases: readonly string[]
}

interface Call extends Callee {
  place: Place
  line: number
  col: number
}

interface Imported {
  module: number
  /** Null for the module itself. */
  name: string | null
}

type Target = Pick<ExtractedRelation, "target" | "module" | "path" | "member" | "value">

const CALLABLE = new Set(["function", "class", "struct", "method", "constant", "variable"])

function modifiersOf(
  descriptor: LanguageDescriptor,
  node: TreeNode,
  source: string
): SymbolModifiers {
  try {
    return descriptor.modifiers(node, source)
  } catch {
    // Recovered syntax may lack the parts a modifier is read from.
    return {}
  }
}

/** Extract one parsed file of a language with a descriptor. */
export function extractGeneric(
  filePath: string,
  source: string,
  root: TreeNode,
  language: string,
  descriptor: LanguageDescriptor
): ExtractedFile {
  const ids = new NodeIds(filePath)
  const nodes: ExtractedNode[] = [fileNode(filePath, path.basename(filePath), lineCount(source))]
  const modules = new Map<string, number>()
  const imports = new Map<string, Imported>()
  const relations: ExtractedRelation[] = []
  const links: ExtractedLink[] = []
  const calls: Call[] = []
  const bases: Array<{ source: number; names: string[]; kind: RelationKind }> = []

  const docstring = (node: TreeNode): string | null => {
    if (language !== "python") return commentAbove(node, source)
    const first = node.childForFieldName?.("body")?.namedChildren[0]
    const text = first?.type === "expression_statement" ? first.namedChildren[0] : undefined
    return text?.type === "string" ? cleanDocstring(text.text) : null
  }

  const visit = (node: TreeNode, place: Place): void => {
    let inner = place
    const baseKind = descriptor.SYMBOL_TYPES[node.type]
    const name =
      baseKind && !(descriptor.shouldSkip?.(node) ?? false) ? descriptor.nodeName(node) : null
    if (baseKind && name) {
      const kind = descriptor.refineKind?.(node, baseKind) ?? baseKind
      const qualified = place.prefix ? `${place.prefix}.${name}` : name
      const modifiers = modifiersOf(descriptor, node, source)
      const index = nodes.length
      nodes.push({
        id: ids.next(qualified),
        kind,
        name,
        qualified_name: qualified,
        parent: place.container,
        start_line: node.startPosition.row + 1,
        start_col: node.startPosition.column,
        end_line: node.endPosition.row + 1,
        end_col: node.endPosition.column,
        docstring: docstring(node),
        signature: modifiers.signature ?? null,
        visibility: modifiers.visibility ?? null,
        is_exported: modifiers.isExported ? 1 : 0,
        is_async: modifiers.isAsync ? 1 : 0,
        is_static: modifiers.isStatic ? 1 : 0,
        return_type: modifiers.returnType ?? null,
      })
      if (kind === "method" && place.self && !place.self.methods.has(name))
        place.self.methods.set(name, index)
      const names = descriptor.baseNames?.(node) ?? []
      if (names.length > 0) bases.push({ source: index, names, kind: "extends" })
      inner = {
        ...place,
        container: index,
        prefix: qualified,
        ...(kind === "class" ? { self: { methods: new Map(), bases: names } } : {}),
      }
    }
    if (node.type === "impl_item" || node.type === "trait_item")
      inner = { ...inner, self: { methods: new Map(), bases: [] } }
    if (descriptor.FUNCTION_TYPES.has(node.type))
      inner = { ...inner, locals: [descriptor.localNames(node), ...inner.locals] }

    if (descriptor.CALL_TYPES.has(node.type)) {
      const callee = descriptor.callee(node)
      if (callee)
        calls.push({
          ...callee,
          place: inner,
          line: node.startPosition.row + 1,
          col: node.startPosition.column,
        })
    }
    if (descriptor.IMPORT_TYPES.has(node.type)) {
      for (const imported of descriptor.importedNames(node)) {
        let at = modules.get(imported.module)
        if (at === undefined) modules.set(imported.module, (at = modules.size))
        // An import inside a function is visible in it alone; close enough here.
        if (!imports.has(imported.alias))
          imports.set(imported.alias, { module: at, name: imported.name })
        if (imported.name !== null)
          relations.push({
            source: 0,
            kind: "imports",
            line: node.startPosition.row + 1,
            col: node.startPosition.column,
            module: at,
            path: imported.name,
          })
      }
      return
    }
    for (const child of node.namedChildren) visit(child, inner)
  }
  visit(root, { container: 0, prefix: "", self: null, locals: [] })

  // ---- linking, once every name of the file is known ----

  /** Symbols by enclosing symbol and name; null when several share both. */
  const declared = new Map<string, number | null>()
  nodes.forEach((node, index) => {
    if (node.parent === null) return
    const key = `${node.parent}\0${node.name}`
    declared.set(key, declared.has(key) ? null : index)
  })
  const within = (parent: number, name: string) => declared.get(`${parent}\0${name}`)

  /** `name` as code at `container` sees it. */
  const lookUp = (name: string, container: number, locals: Place["locals"]): Target => {
    for (let at: number | null = container; at !== null; at = nodes[at]!.parent) {
      // A class's own names are not in scope in its methods.
      if (nodes[at]!.kind === "class" && at !== container) continue
      const found = within(at, name)
      if (found) return { target: found }
      if (found === null) return { member: name }
    }
    if (locals.some((names) => names.has(name))) return { value: name }
    const imported = imports.get(name)
    if (imported) return { module: imported.module, path: imported.name ?? "*" }
    return { member: name }
  }

  const methodOf = (self: Self, name: string): Target => {
    const own = self.methods.get(name)
    if (own !== undefined) return { target: own }
    for (const base of self.bases) {
      const parent = lookUp(base, 0, [])
      if (parent.target !== undefined) {
        const inherited = within(parent.target, name)
        if (inherited) return { target: inherited }
      } else if (parent.module !== undefined) return { ...parent, member: name }
    }
    return { member: name }
  }

  const targetOf = ({ name, on, place }: Call): Target => {
    if (on === undefined) return lookUp(name, place.container, place.locals)
    if (on === null) return { member: name }
    if (on === "self") return place.self ? methodOf(place.self, name) : { member: name }
    if (place.locals.some((names) => names.has(on))) return { member: name }
    const receiver = lookUp(on, place.container, [])
    if (receiver.target !== undefined) {
      const found = within(receiver.target, name)
      return found ? { target: found } : { member: name }
    }
    if (receiver.module === undefined) return { member: name }
    return receiver.path === "*"
      ? { module: receiver.module, path: name }
      : { module: receiver.module, path: receiver.path!, member: name }
  }

  for (const call of calls) {
    const { container } = call.place
    const target = targetOf(call)
    if (target.target === container) continue
    if (target.target !== undefined && !CALLABLE.has(nodes[target.target]!.kind)) continue
    relations.push({ source: container, kind: "calls", line: call.line, col: call.col, ...target })
  }
  const inherit = (source: number, name: string, kind: RelationKind) => {
    const target = lookUp(name, 0, [])
    if (target.target === source) return
    const { start_line: line, start_col: col } = nodes[source]!
    relations.push({ source, kind, line, col, ...target })
    if (target.target !== undefined || target.module !== undefined)
      links.push({ owner: source, role: "base", name: "", ...target })
  }
  for (const { source: from, names, kind } of bases)
    for (const name of names) inherit(from, name, kind)
  for (const { from, to } of descriptor.implEdges?.(root) ?? []) {
    const type = within(0, from)
    if (type) inherit(type, to, "implements")
  }

  nodes.forEach((node, index) => {
    if (node.parent === 0) links.push({ owner: 0, role: "export", name: node.name, target: index })
  })
  return { language, nodes, modules: [...modules.keys()], relations, links, errors: [] }
}
