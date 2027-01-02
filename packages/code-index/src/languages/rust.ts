// Rust extraction descriptor (tree-sitter-rust).

import type { Callee, ImportedName, SymbolModifiers, TreeNode } from "./index.ts"

/**
 * AST node type → graph symbol kind. `function_item` is refined to `method`
 * when it lives inside an `impl_item`/`trait_item` (see `refineKind`).
 */
export const SYMBOL_TYPES: Readonly<Record<string, string>> = Object.freeze({
  function_item: "function",
  struct_item: "struct",
  enum_item: "enum",
  union_item: "struct",
  trait_item: "trait",
  type_item: "type_alias",
  const_item: "constant",
  static_item: "constant",
  macro_definition: "function",
})

/** Call-site node types → an unresolved `calls` edge. */
export const CALL_TYPES: ReadonlySet<string> = Object.freeze(
  new Set(["call_expression", "macro_invocation"])
)

/** Import node types → an unresolved `imports` edge. */
export const IMPORT_TYPES: ReadonlySet<string> = Object.freeze(new Set(["use_declaration"]))

export const FUNCTION_TYPES: ReadonlySet<string> = Object.freeze(
  new Set(["function_item", "closure_expression"])
)

/** Symbol name — Rust declarations use the `name` field. */
export function nodeName(node: TreeNode): string | null {
  const named = node.childForFieldName?.("name")
  if (named) return named.text
  for (const child of node.namedChildren ?? []) {
    if (child.type === "identifier" || child.type === "type_identifier") return child.text
  }
  return null
}

/** A `function_item` inside an impl/trait body is a method. */
export function refineKind(node: TreeNode, baseKind: string): string {
  if (node.type !== "function_item") return baseKind
  let p = node.parent
  while (p) {
    if (p.type === "impl_item" || p.type === "trait_item") return "method"
    if (p.type === "source_file" || p.type === "mod_item") break
    p = p.parent
  }
  return baseKind
}

export function shouldSkip(node: TreeNode): boolean {
  return nodeName(node) == null
}

/** What a call or a macro invocation names: `f(…)`, `A::f(…)`, `x.f(…)`. */
export function callee(callNode: TreeNode): Callee | null {
  const fn =
    callNode.childForFieldName?.("macro") ?? callNode.childForFieldName?.("function") ?? null
  if (!fn) return null
  const target = fn.type === "generic_function" ? (fn.childForFieldName?.("function") ?? fn) : fn
  if (target.type === "identifier") return { name: target.text }
  const isPath = target.type === "scoped_identifier"
  if (!isPath && target.type !== "field_expression") return null
  const name = target.childForFieldName?.(isPath ? "name" : "field")?.text
  const on = target.childForFieldName?.(isPath ? "path" : "value")
  const isPlain = on?.type === "identifier" || on?.type === "self"
  return name ? { name, on: isPlain ? on.text : null } : null
}

/** Right-most path/field segment: `a::b::c` / `obj.method` → `c` / `method`. */
function lastSegment(node: TreeNode | null | undefined): string | null {
  if (!node) return null
  if (node.type === "identifier" || node.type === "type_identifier") return node.text
  if (node.type === "scoped_identifier") {
    const name = node.childForFieldName?.("name")
    if (name) return name.text
  }
  if (node.type === "field_expression") {
    const field = node.childForFieldName?.("field")
    if (field) return field.text
  }
  const named = node.namedChildren ?? []
  for (let i = named.length - 1; i >= 0; i--) {
    const t = lastSegment(named[i])
    if (t) return t
  }
  return null
}

/** The names a `use` declaration binds; `use a::{b, c as d}` binds two. */
export function importedNames(node: TreeNode): ImportedName[] {
  const out: ImportedName[] = []
  const join = (left: string, right: string) =>
    left && right ? `${left}::${right}` : left || right
  const add = (prefix: string, path: string, alias?: string) => {
    const full = join(prefix, collapse(path))
    const cut = full.lastIndexOf("::")
    const name = cut === -1 ? full : full.slice(cut + 2)
    if (name === "self") {
      const from = full.slice(0, cut)
      out.push({ module: from, name: null, alias: alias ?? from.slice(from.lastIndexOf("::") + 2) })
    } else if (cut === -1) out.push({ module: full, name: null, alias: alias ?? name })
    else out.push({ module: full.slice(0, cut), name, alias: alias ?? name })
  }
  const visit = (item: TreeNode, prefix: string): void => {
    switch (item.type) {
      case "scoped_use_list": {
        const path = collapse(item.childForFieldName?.("path")?.text ?? "")
        const list = item.childForFieldName?.("list")
        if (list) visit(list, join(prefix, path))
        return
      }
      case "use_list":
        for (const child of item.namedChildren) visit(child, prefix)
        return
      case "use_as_clause":
        return add(
          prefix,
          item.childForFieldName?.("path")?.text ?? "",
          item.childForFieldName?.("alias")?.text
        )
      case "identifier":
      case "scoped_identifier":
      case "self":
        return add(prefix, item.text)
    }
  }
  const argument = node.childForFieldName?.("argument")
  if (argument) visit(argument, "")
  return out
}

/** The names bound by a function's or closure's parameters and `let`s. */
export function localNames(functionNode: TreeNode): Set<string> {
  const names = new Set<string>()
  const targets = (node: TreeNode | null | undefined) => {
    if (!node) return
    if (node.type === "identifier" || node.type === "shorthand_field_identifier")
      names.add(node.text)
    else for (const child of node.namedChildren ?? []) targets(child)
  }
  for (const parameter of functionNode.childForFieldName?.("parameters")?.namedChildren ?? [])
    targets(parameter.childForFieldName?.("pattern") ?? parameter)
  const visit = (node: TreeNode) => {
    if (node.type === "let_declaration" || node.type === "for_expression")
      targets(node.childForFieldName?.("pattern"))
    else if (node.type === "let_condition" || node.type === "match_pattern") targets(node)
    for (const child of node.namedChildren ?? [])
      if (child.type !== "function_item" && child.type !== "closure_expression") visit(child)
  }
  const body = functionNode.childForFieldName?.("body")
  if (body) visit(body)
  return names
}

/**
 * Inheritance / trait-impl base names. For a `trait_item` with supertraits
 * (`trait A: B`), returns the bounds. `impl X for Y` edges are emitted by the
 * extractor's Rust impl hook, not here.
 */
export function baseNames(node: TreeNode): string[] {
  const out: string[] = []
  const bounds = node.childForFieldName?.("bounds")
  if (bounds) {
    for (const child of bounds.namedChildren ?? []) {
      if (child.type === "type_identifier") out.push(child.text)
    }
  }
  return out
}

/** Modifiers + signature for a Rust symbol node. */
export function modifiers(node: TreeNode, source: string): SymbolModifiers {
  let isExported = false
  let isAsync = false
  for (const child of node.children ?? []) {
    if (child.type === "visibility_modifier") isExported = true
    if (child.type === "function_modifiers" && /\basync\b/.test(child.text)) isAsync = true
  }
  if (!isAsync && /\basync\s+fn\b/.test(sliceHead(node, source))) isAsync = true
  const returnTypeNode = node.childForFieldName?.("return_type")
  const returnType = returnTypeNode ? collapse(returnTypeNode.text) : null
  return {
    isExported,
    isAsync,
    isStatic: node.type === "static_item",
    isAbstract: false,
    visibility: isExported ? "pub" : null,
    returnType,
    signature: buildSignature(node, source),
  }
}

export function buildSignature(node: TreeNode, source: string): string {
  const body = node.childForFieldName?.("body")
  const end = body ? body.startIndex : node.endIndex
  return collapse(source.slice(node.startIndex, end))
}

/**
 * Rust-specific structural edges the generic extractor can't infer: for each
 * `impl Trait for Type` block emit an `implements` reference from `Type` to
 * `Trait`. Returns `{ from, to }[]` of bare type names.
 */
export function implEdges(root: TreeNode): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = []
  const visit = (node: TreeNode) => {
    if (node.type === "impl_item") {
      const traitNode = node.childForFieldName?.("trait")
      const typeNode = node.childForFieldName?.("type")
      if (traitNode && typeNode) {
        const from = lastSegment(typeNode)
        const to = lastSegment(traitNode)
        if (from && to) out.push({ from, to })
      }
    }
    for (const child of node.namedChildren ?? []) visit(child)
  }
  visit(root)
  return out
}

function sliceHead(node: TreeNode, source: string): string {
  return source.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + 64))
}

function collapse(text: unknown): string {
  return String(text).replace(/\s+/g, " ").trim().slice(0, 400)
}
