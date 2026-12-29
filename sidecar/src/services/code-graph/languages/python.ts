// Python extraction descriptor (tree-sitter-python).

import type { Callee, ImportedName, SymbolModifiers, TreeNode } from "./index.ts"

/**
 * AST node type → graph symbol kind. `function_definition` is refined to
 * `method` inside a class body; module/class-level `assignment` becomes
 * constant/variable (see `refineKind`).
 */
export const SYMBOL_TYPES: Readonly<Record<string, string>> = Object.freeze({
  function_definition: "function",
  class_definition: "class",
  assignment: "variable",
})

/** Call-site node types → an unresolved `calls` edge. */
export const CALL_TYPES: ReadonlySet<string> = Object.freeze(new Set(["call"]))

/** Import node types → an unresolved `imports` edge. */
export const IMPORT_TYPES: ReadonlySet<string> = Object.freeze(
  new Set(["import_statement", "import_from_statement"])
)

export const FUNCTION_TYPES: ReadonlySet<string> = Object.freeze(
  new Set(["function_definition", "lambda"])
)

/** Symbol name. Assignments use the left-hand identifier. */
export function nodeName(node: TreeNode): string | null {
  if (node.type === "assignment") {
    const left = node.childForFieldName?.("left")
    if (left && left.type === "identifier") return left.text
    return null // tuple/subscript targets are not first-class symbols
  }
  const named = node.childForFieldName?.("name")
  if (named) return named.text
  for (const child of node.namedChildren ?? []) {
    if (child.type === "identifier") return child.text
  }
  return null
}

/**
 * Refine kind: a `function_definition` inside a class body is a `method`; an
 * `assignment` whose name is ALL_CAPS is a `constant`, otherwise a `variable`.
 * Only module- and class-level assignments are kept (the extractor skips those
 * nested inside function bodies).
 */
export function refineKind(node: TreeNode, baseKind: string): string {
  if (node.type === "function_definition") {
    let p = node.parent
    // function_definition → block → class_definition
    while (p) {
      if (p.type === "class_definition") return "method"
      if (p.type === "module" || p.type === "function_definition") break
      p = p.parent
    }
    return baseKind
  }
  if (node.type === "assignment") {
    const name = nodeName(node)
    return name && /^[A-Z][A-Z0-9_]*$/.test(name) ? "constant" : "variable"
  }
  return baseKind
}

/**
 * Skip un-named declarations and assignments nested inside a function body
 * (locals are noise for a symbol graph). Module- and class-level assignments
 * are kept.
 */
export function shouldSkip(node: TreeNode): boolean {
  if (nodeName(node) == null) return true
  if (node.type === "assignment") {
    let p = node.parent
    while (p) {
      if (p.type === "function_definition") return true
      if (p.type === "module" || p.type === "class_definition") return false
      p = p.parent
    }
  }
  return false
}

/** What a `call` node calls: `f(…)`, `a.f(…)`, or `….f(…)`. */
export function callee(callNode: TreeNode): Callee | null {
  const fn = callNode.childForFieldName?.("function")
  if (fn?.type === "identifier") return { name: fn.text }
  if (fn?.type !== "attribute") return null
  const name = fn.childForFieldName?.("attribute")?.text
  const object = fn.childForFieldName?.("object")
  return name ? { name, on: object?.type === "identifier" ? object.text : null } : null
}

/** `a.b.c(…)` → `c`; `f(…)` → `f`. */
function lastAttr(node: TreeNode | null | undefined): string | null {
  if (!node) return null
  if (node.type === "identifier") return node.text
  if (node.type === "attribute") {
    const attr = node.childForFieldName?.("attribute")
    if (attr) return attr.text
  }
  const named = node.namedChildren ?? []
  for (let i = named.length - 1; i >= 0; i--) {
    const t = lastAttr(named[i])
    if (t) return t
  }
  return null
}

/** The names `import a.b as c` or `from .m import f as g` binds. */
export function importedNames(node: TreeNode): ImportedName[] {
  const out: ImportedName[] = []
  const from =
    node.type === "import_from_statement"
      ? collapse(node.childForFieldName?.("module_name")?.text ?? "")
      : null
  let isModuleName = from !== null
  for (const child of node.namedChildren ?? []) {
    if (isModuleName) {
      // The first name of `from m import …` is `m` itself.
      isModuleName = false
      continue
    }
    const target = child.type === "aliased_import" ? child.childForFieldName?.("name") : child
    if (target?.type !== "dotted_name") continue
    const written = collapse(target.text)
    const alias = child.type === "aliased_import" ? child.childForFieldName?.("alias")?.text : null
    if (from !== null) out.push({ module: from, name: written, alias: alias ?? written })
    // `import a.b` binds `a`; only an alias names the whole path.
    else out.push({ module: written, name: null, alias: alias ?? written })
  }
  return out
}

const NESTED = new Set(["function_definition", "lambda", "class_definition"])

/** Parameters, assignments, loop variables and `as` names of a function. */
export function localNames(functionNode: TreeNode): Set<string> {
  const names = new Set<string>()
  const targets = (node: TreeNode | null | undefined) => {
    if (!node) return
    if (node.type === "identifier") names.add(node.text)
    else if (node.type !== "attribute" && node.type !== "subscript")
      for (const child of node.namedChildren ?? []) targets(child)
  }
  for (const parameter of functionNode.childForFieldName?.("parameters")?.namedChildren ?? []) {
    // `x: int = 1` names `x`; the rest of a parameter are types and values.
    targets(parameter.childForFieldName?.("name") ?? parameter.namedChildren[0] ?? parameter)
  }
  const visit = (node: TreeNode) => {
    if (
      node.type === "assignment" ||
      node.type === "for_statement" ||
      node.type === "for_in_clause"
    )
      targets(node.childForFieldName?.("left"))
    else if (node.type === "as_pattern_target") targets(node)
    else if (node.type === "named_expression") targets(node.childForFieldName?.("name"))
    for (const child of node.namedChildren ?? []) if (!NESTED.has(child.type)) visit(child)
  }
  const body = functionNode.childForFieldName?.("body")
  if (body) visit(body)
  return names
}

/** Base classes of a `class_definition`. */
export function baseNames(node: TreeNode): string[] {
  const out: string[] = []
  const supers = node.childForFieldName?.("superclasses")
  if (supers) {
    for (const child of supers.namedChildren ?? []) {
      if (child.type === "identifier") out.push(child.text)
      else if (child.type === "attribute") {
        const t = lastAttr(child)
        if (t) out.push(t)
      }
    }
  }
  return out
}

/** Modifiers + signature for a Python symbol node. */
export function modifiers(node: TreeNode, source: string): SymbolModifiers {
  const name = nodeName(node)
  // Convention: leading underscore → "private"-ish; dunder stays public.
  let visibility: string | null = null
  if (name && name.startsWith("_") && !name.startsWith("__")) visibility = "private"
  let isAsync = false
  for (const child of node.children ?? []) {
    if (child.type === "async") isAsync = true
  }
  if (!isAsync && /^\s*async\s+def\b/.test(sliceHead(node, source))) isAsync = true
  // Python module-level names are "exported" unless underscore-prefixed.
  const isExported = node.type !== "assignment" ? !visibility : !visibility
  return {
    isExported,
    isAsync,
    isStatic: false,
    isAbstract: false,
    visibility,
    returnType: returnTypeOf(node),
    signature: buildSignature(node, source),
  }
}

function returnTypeOf(node: TreeNode): string | null {
  if (node.type !== "function_definition") return null
  const rt = node.childForFieldName?.("return_type")
  return rt ? collapse(rt.text) : null
}

export function buildSignature(node: TreeNode, source: string): string {
  if (node.type === "assignment") return collapse(source.slice(node.startIndex, node.endIndex))
  const body = node.childForFieldName?.("body")
  const end = body ? body.startIndex : node.endIndex
  return collapse(source.slice(node.startIndex, end)).replace(/:\s*$/, "")
}

function sliceHead(node: TreeNode, source: string): string {
  return source.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + 64))
}

function collapse(text: unknown): string {
  return String(text).replace(/\s+/g, " ").trim().slice(0, 400)
}
