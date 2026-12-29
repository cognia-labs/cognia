// TypeScript, TSX and JavaScript extraction.
//
// One walk over the syntax tree collects the file's symbols, its scopes and
// every mention of a name. When the walk is over, each mention is looked up the
// way the language does it: innermost scope first, hoisted declarations
// included, and only then outside the file. What that settles becomes a
// relation; what it cannot settle is kept as such (`ExtractedRelation`), never
// matched to a symbol that happens to have the same name.
//
// Types take part only as far as they are written down: a parameter's
// annotation, `new F()`, a declared return type. That is enough to follow
// `store.get()` to the interface that declares `get`. There is no inference.
// `Promise<T>` counts as `T` and `await` changes nothing, since the difference
// never decides where a name is declared.

import path from "node:path"

import { collapse, commentAbove } from "./docstring.ts"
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
import type { TreeNode } from "./languages/index.ts"

// ---- what the walk collects ----

/** An expression or a type, as far as finding its declaration needs it. */
type Expr =
  | { k: "name"; name: string; types: boolean; scope: Scope }
  | { k: "member"; of: Expr; name: string }
  /** `f()`, which stands for what `f` returns. */
  | { k: "call"; callee: Expr }
  /** One element of `x`, by position: what it is depends on `x` alone. */
  | { k: "element"; of: Expr }
  /** A value of that type: `new F()`, `x: F`, `x as F`. */
  | { k: "instance"; of: Expr }
  /** `typeof x` as a type, which is `x` again once something has that type. */
  | { k: "typeof"; of: Expr }
  /** `A & B`: a member may come from either. */
  | { k: "all"; of: Expr[] }
  | { k: "module"; module: number }
  /** An object literal or an object type, known once its node has been visited. */
  | { k: "object"; id: number }
  | { k: "binding"; binding: Binding }
  /** `super`. */
  | { k: "super"; self: Binding }
  /** Built into the language or the platform: nothing of ours can be meant. */
  | { k: "external" }
  | { k: "unknown" }

/** What a declared name stands for. */
interface Binding {
  /** Its symbol. */
  node?: number
  /** Where its members are recorded when that is another symbol: the function that builds it. */
  owner?: number
  /** Imported: `path` of `module`. */
  module?: number
  path?: string
  /** The declared type, which wins over what the value would tell. */
  type?: Expr
  /** Another name for this. */
  alias?: Expr
  /** Taken from the property of this name (`const { a: b } = x` binds `b` to `a`). */
  property?: string
  returns?: Expr
  members?: Map<string, Binding>
  bases?: Expr[]
  isEnum?: boolean
  /** Declared by an overload so far; the implementation takes the symbol over. */
  overload?: boolean
}

interface Scope {
  parent: Scope | null
  /** The scope `var` declares into. */
  hoist: Scope
  values: Map<string, Binding>
  types: Map<string, Binding>
}

interface Context {
  scope: Scope
  /** The symbol whose code is being walked. */
  container: number
  /** Qualified name of the container, or "". */
  prefix: string
  /** What `this` is. */
  self: Binding | null
  /** Direct statements of the module or of a namespace. */
  topLevel: boolean
  /** The statement is `export …`. */
  exported: boolean
  /** The namespace the statements are in. */
  namespace: Binding | null
  /** The enclosing function's returned expressions; null outside of one. */
  returned: Expr[] | null
}

interface Mention {
  source: number
  kind: RelationKind
  line: number
  col: number
  expr: Expr
}

/** Where an expression leads. */
type Meaning =
  | { m: "symbol"; binding: Binding; instance: boolean }
  | { m: "import"; module: number; path: string; member: string | null; instance: boolean }
  | { m: "external" }
  | { m: "unknown" }

const EXTERNAL: Meaning = { m: "external" }
const UNKNOWN: Meaning = { m: "unknown" }
const EXTERNAL_EXPR: Expr = { k: "external" }
const UNKNOWN_EXPR: Expr = { k: "unknown" }

/** Aliases of aliases are followed this far; a cycle ends as unknown. */
const MAX_STEPS = 16
const SIGNATURE_CHARS = 400

/** Generic types that hold what they are given, for finding a member's declaration. */
const TRANSPARENT_TYPES = new Set([
  "Promise",
  "PromiseLike",
  "Awaited",
  "Readonly",
  "Partial",
  "Required",
  "NonNullable",
  "Pick",
  "Omit",
])

/** Methods of the promise around a value, which counts as the value here. */
const PROMISE_METHODS = new Set(["then", "catch", "finally"])

const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "generator_function"])

/** Values of the language itself, whose members are all built in. */
const LITERALS = new Set([
  "string",
  "template_string",
  "number",
  "regex",
  "array",
  "true",
  "false",
  "null",
  "undefined",
  "unary_expression",
  "update_expression",
])

const BUILT_IN_TYPES = new Set([
  "literal_type",
  "template_literal_type",
  "array_type",
  "tuple_type",
])

const field = (node: TreeNode, name: string): TreeNode | null =>
  node.childForFieldName?.(name) ?? null

/** `(x)`, `x as T`, `x satisfies T` and `x!` → `x`. */
function unwrap(node: TreeNode): TreeNode {
  let current = node
  for (;;) {
    if (
      current.type !== "parenthesized_expression" &&
      current.type !== "as_expression" &&
      current.type !== "satisfies_expression" &&
      current.type !== "non_null_expression"
    )
      return current
    const inner = current.namedChildren.find((child) => child.type !== "comment")
    if (!inner) return current
    current = inner
  }
}

/**
 * What a call calls. With type arguments, the grammar puts a prefix operator
 * inside the callee: `await f<T>(x)` parses as `(await f)<T>(x)`.
 */
function calleeOf(call: TreeNode): TreeNode | null {
  let callee = field(call, "function")
  if (!field(call, "type_arguments")) return callee
  while (callee?.type === "await_expression" || callee?.type === "unary_expression")
    callee = field(callee, "argument") ?? callee.namedChildren[0] ?? null
  return callee
}

/** The text of a property name: `a`, `"a"`, `#a`, or `[a]` as written. */
function propertyName(node: TreeNode | null): string | null {
  if (!node) return null
  if (node.type === "string") return node.text.slice(1, -1)
  return node.text
}

/** Whether an object literal holds a function under one of its names. */
function holdsFunctions(object: TreeNode): boolean {
  return object.namedChildren.some((child) => {
    if (child.type === "method_definition") return true
    const value = child.type === "pair" ? field(child, "value") : null
    return value !== null && FUNCTION_VALUES.has(unwrap(value).type)
  })
}

/**
 * Source the grammar can read, for a file it rejects as written. It does not know
 * `import("./x").T` in every place a type may stand, nor `export type *`, and it
 * takes a plain `&` in a JSX attribute for a broken character reference and `<!--`
 * in a pattern for a comment. Each has an equivalent of the same length that it does know, so that every position in
 * the tree is still a position in the file.
 */
export interface ReadableSource {
  text: string
  /** Where a name now stands for `import("…")`, and what that imports. */
  typeImports: ReadonlyMap<number, string>
}

const TYPE_IMPORT =
  /\bimport\((["'])([^"'\n]+)\1\)(?=\s*\.\s*(?!then\b|catch\b|finally\b)[A-Za-z_$])/g

/** Null when `source` has nothing to put differently. */
export function readableTypeScript(source: string): ReadableSource | null {
  const typeImports = new Map<number, string>()
  const text = source
    // A promise has no property but its methods, so anything else is a type.
    .replace(TYPE_IMPORT, (whole, _quote, specifier: string, at: number) => {
      typeImports.set(at, specifier)
      return "$".padEnd(whole.length, "_")
    })
    .replace(/\bexport(\s+)type(\s+)\*/g, "export$1    $2*")
    .replace(
      /(\s[\w:-]+=)("[^"]*"|'[^']*')/g,
      (_whole, name: string, value: string) => name + value.replace(/&/g, "+")
    )
    // Inside a string or a pattern these are text; the grammar stops at them.
    .replace(/<!--/g, "<!__")
    .replaceAll("\0", " ")
  return text === source ? null : { text, typeImports }
}

/** Extract one parsed TypeScript or JavaScript file. */
export function extractTypeScript(
  filePath: string,
  source: string,
  root: TreeNode,
  language: string,
  typeImports: ReadonlyMap<number, string> = new Map()
): ExtractedFile {
  return new TypeScriptFile(filePath, source, language, typeImports).extract(root)
}

class TypeScriptFile {
  readonly #source: string
  readonly #language: string
  readonly #typeImports: ReadonlyMap<number, string>
  readonly #ids: NodeIds
  readonly #nodes: ExtractedNode[]
  readonly #modules = new Map<string, number>()
  readonly #mentions: Mention[] = []
  /** Everything with a symbol, in the order declared. */
  readonly #symbols: Binding[] = []
  /** Object literals and object types by syntax node id. */
  readonly #objects = new Map<number, Binding>()
  readonly #exports: Array<{ name: string; expr: Expr }> = []
  readonly #stars: number[] = []

  constructor(
    filePath: string,
    source: string,
    language: string,
    typeImports: ReadonlyMap<number, string>
  ) {
    this.#source = source
    this.#language = language
    this.#typeImports = typeImports
    this.#ids = new NodeIds(filePath)
    this.#nodes = [fileNode(filePath, path.basename(filePath), lineCount(source))]
  }

  extract(root: TreeNode): ExtractedFile {
    const scope = this.#scope(null)
    this.#children(root, {
      scope,
      container: 0,
      prefix: "",
      self: null,
      topLevel: true,
      exported: false,
      namespace: null,
      returned: null,
    })
    const links = this.#links()
    return {
      language: this.#language,
      nodes: this.#nodes,
      modules: [...this.#modules.keys()],
      relations: this.#relations(),
      links,
      errors: [],
    }
  }

  // ---- symbols and scopes ----

  #scope(parent: Scope | null, hoists = true): Scope {
    const scope = { parent, values: new Map(), types: new Map() } as unknown as Scope
    scope.hoist = hoists || !parent ? scope : parent.hoist
    return scope
  }

  #block(ctx: Context): Context {
    return { ...ctx, scope: this.#scope(ctx.scope, false), topLevel: false, exported: false }
  }

  #module(specifier: string): number {
    let index = this.#modules.get(specifier)
    if (index === undefined) {
      index = this.#modules.size
      this.#modules.set(specifier, index)
    }
    return index
  }

  /** Add a symbol: `whole` is its text, `head` the part whose modifiers and signature it has. */
  #symbol(
    ctx: Context,
    kind: string,
    name: string,
    whole: TreeNode,
    head: TreeNode,
    value: TreeNode = head
  ): number {
    const qualified = ctx.prefix ? `${ctx.prefix}.${name}` : name
    const index = this.#nodes.length
    this.#nodes.push({
      id: this.#ids.next(qualified),
      kind,
      name,
      qualified_name: qualified,
      parent: ctx.container,
      ...this.#describe(whole, head, value),
      is_exported: 0,
    })
    return index
  }

  /** Position, documentation and modifiers of a declaration. */
  #describe(whole: TreeNode, head: TreeNode, value: TreeNode) {
    let isAsync = false
    let isStatic = false
    let visibility: string | null = null
    for (const child of head.children ?? []) {
      if (child.type === "async") isAsync = true
      else if (child.type === "static") isStatic = true
      else if (child.type === "accessibility_modifier") visibility = child.text
    }
    if (value !== head)
      for (const child of value.children ?? []) if (child.type === "async") isAsync = true
    const body = field(value, "body")
    const returns = field(value, "return_type")
    const text = collapse(
      this.#source.slice(head.startIndex, body ? body.startIndex : head.endIndex)
    )
    return {
      start_line: whole.startPosition.row + 1,
      start_col: whole.startPosition.column,
      end_line: whole.endPosition.row + 1,
      end_col: whole.endPosition.column,
      docstring: commentAbove(whole, this.#source),
      signature: text.slice(0, SIGNATURE_CHARS),
      visibility,
      is_async: isAsync ? 1 : 0,
      is_static: isStatic ? 1 : 0,
      return_type: returns ? collapse(returns.text.replace(/^:\s*/, "")) : null,
    }
  }

  /** The statement a declaration is, with `export` and `declare` around it. */
  #statement(node: TreeNode): TreeNode {
    let current = node
    while (
      current.parent &&
      (current.parent.type === "export_statement" || current.parent.type === "ambient_declaration")
    )
      current = current.parent
    return current
  }

  /** Bind a declared name, and export it when its statement does. */
  #declare(ctx: Context, name: string, binding: Binding, space: "values" | "types" | "both") {
    // A second declaration (a merged interface, a redeclared `var`) keeps the first meaning.
    if (space !== "types" && !ctx.scope.values.has(name)) ctx.scope.values.set(name, binding)
    if (space !== "values" && !ctx.scope.types.has(name)) ctx.scope.types.set(name, binding)
    if (!ctx.exported) return
    if (ctx.namespace) {
      ctx.namespace.members ??= new Map()
      if (!ctx.namespace.members.has(name)) ctx.namespace.members.set(name, binding)
    } else this.#exports.push({ name, expr: { k: "binding", binding } })
  }

  #bound(node: number, more: Omit<Binding, "node"> = {}): Binding {
    const binding: Binding = { node, ...more }
    this.#symbols.push(binding)
    return binding
  }

  #mention(ctx: Context, kind: RelationKind, at: TreeNode, expr: Expr) {
    this.#mentions.push({
      source: ctx.container,
      kind,
      line: at.startPosition.row + 1,
      col: at.startPosition.column,
      expr,
    })
  }

  // ---- the walk ----

  #children(node: TreeNode, ctx: Context) {
    for (const child of node.namedChildren) this.#visit(child, ctx)
  }

  #visit(node: TreeNode, ctx: Context): void {
    switch (node.type) {
      case "comment":
      case "property_identifier":
      case "private_property_identifier":
      case "statement_identifier":
      case "string":
      case "number":
      case "regex":
      case "predefined_type":
        return

      // Modules
      case "import_statement":
        return this.#import(node, ctx)
      case "import_alias":
        return this.#importAlias(node, ctx)
      case "export_statement":
        return this.#export(node, ctx)

      // Declarations
      case "function_declaration":
      case "generator_function_declaration":
      case "function_signature":
        return this.#functionDeclaration(node, ctx, null)
      case "class_declaration":
      case "abstract_class_declaration":
      case "class":
        return this.#classDeclaration(node, ctx, null)
      case "interface_declaration":
        return this.#interface(node, ctx)
      case "type_alias_declaration":
        return this.#typeAlias(node, ctx)
      case "enum_declaration":
        return this.#enum(node, ctx)
      case "internal_module":
      case "module":
        return this.#namespace(node, ctx)
      case "lexical_declaration":
      case "variable_declaration":
        return this.#variables(node, ctx)
      case "ambient_declaration":
        // `declare global { … }` holds its statements in a bare block.
        for (const child of node.namedChildren)
          if (child.type === "statement_block") this.#children(child, this.#block(ctx))
          else this.#visit(child, ctx)
        return
      case "expression_statement":
        // `namespace N {}` parses as an expression statement.
        return this.#children(node, ctx)

      // Scopes
      case "statement_block":
      case "for_statement":
      case "switch_body":
      case "class_static_block":
        return this.#children(node, this.#block(ctx))
      case "for_in_statement":
        return this.#forIn(node, ctx)
      case "catch_clause":
        return this.#catch(node, ctx)
      case "arrow_function":
        this.#function(node, ctx, {})
        return
      case "function_expression":
      case "generator_function":
        // Called with a `this` of its own.
        this.#function(node, { ...ctx, self: null }, {})
        return
      case "return_statement": {
        const value = node.namedChildren.find((child) => child.type !== "comment")
        if (value) this.#returned(value, ctx)
        return
      }

      // Expressions
      case "identifier":
      case "shorthand_property_identifier":
        return this.#mention(ctx, "references", node, this.#name(node.text, ctx.scope, false))
      case "member_expression":
        return this.#memberExpression(node, ctx)
      case "call_expression":
        return this.#call(node, ctx)
      case "new_expression":
        return this.#new(node, ctx)
      case "object":
        return this.#object(node, ctx, false)
      case "assignment_expression":
        return this.#assignment(node, ctx)
      case "jsx_opening_element":
      case "jsx_self_closing_element":
        return this.#jsx(node, ctx)
      case "jsx_closing_element":
        return

      // Types
      case "type_identifier":
        return this.#mention(ctx, "types", node, this.#name(node.text, ctx.scope, true))
      case "nested_type_identifier":
        return this.#mention(ctx, "types", node, this.#typeExpr(node, ctx.scope))
      case "type_query": {
        const target = node.namedChildren[0]
        if (target) this.#mention(ctx, "types", target, this.#expr(target, ctx))
        const args = field(node, "type_arguments")
        if (args) this.#visit(args, ctx)
        return
      }
      case "function_type":
      case "constructor_type":
      case "call_signature":
      case "construct_signature":
      case "method_signature":
      case "abstract_method_signature":
        return this.#signature(node, ctx)
      case "required_parameter":
      case "optional_parameter": {
        // Of a type: a function's own parameters are declared by `#parameters`.
        const type = field(node, "type")
        if (type) this.#visit(type, ctx)
        return
      }
      case "type_predicate": {
        const type = field(node, "type")
        if (type) this.#visit(type, ctx)
        return
      }
      case "property_signature": {
        const type = field(node, "type")
        if (type) this.#visit(type, ctx)
        return
      }
      case "object_type":
        return this.#members(node, ctx, this.#object_(node), false)
      case "index_signature":
        return this.#indexSignature(node, ctx)
      case "conditional_type":
        return this.#children(node, this.#block(ctx))
      case "infer_type": {
        const [name, constraint] = node.namedChildren
        if (name) ctx.scope.types.set(name.text, {})
        if (constraint) this.#visit(constraint, ctx)
        return
      }

      default:
        this.#children(node, ctx)
    }
  }

  // ---- modules ----

  #import(node: TreeNode, ctx: Context) {
    const clause = node.namedChildren.find(
      (child) => child.type === "import_clause" || child.type === "import_require_clause"
    )
    const from = field(node, "source") ?? (clause ? field(clause, "source") : null)
    const specifier = propertyName(from)
    if (!specifier) return
    const moduleAt = this.#module(specifier)
    const bind = (name: TreeNode, exportName: string, at: TreeNode = name) => {
      const binding: Binding = { module: moduleAt, path: exportName }
      ctx.scope.values.set(name.text, binding)
      ctx.scope.types.set(name.text, binding)
      if (exportName !== "*") this.#mention(ctx, "imports", at, { k: "binding", binding })
    }
    for (const child of clause?.namedChildren ?? []) {
      if (child.type === "identifier")
        bind(child, clause!.type === "import_require_clause" ? "*" : "default")
      else if (child.type === "namespace_import") {
        const name = child.namedChildren[0]
        if (name) bind(name, "*")
      } else if (child.type === "named_imports") {
        for (const entry of child.namedChildren) {
          const name = field(entry, "name")
          if (name) bind(field(entry, "alias") ?? name, propertyName(name)!, name)
        }
      }
    }
  }

  /** `import A = N.B` */
  #importAlias(node: TreeNode, ctx: Context) {
    const [name, target] = node.namedChildren
    if (!name || !target) return
    this.#declare(ctx, name.text, { alias: this.#expr(target, ctx) }, "both")
  }

  #export(node: TreeNode, ctx: Context) {
    const from = field(node, "source")
    const clause = node.namedChildren.find((child) => child.type === "export_clause")
    if (from) {
      const at = this.#module(propertyName(from)!)
      const namespace = node.namedChildren.find((child) => child.type === "namespace_export")
      if (clause) {
        for (const entry of clause.namedChildren) {
          const name = field(entry, "name")
          if (!name) continue
          const binding: Binding = { module: at, path: propertyName(name)! }
          const expr: Expr = { k: "binding", binding }
          this.#exports.push({ name: propertyName(field(entry, "alias") ?? name)!, expr })
          this.#mention(ctx, "exports", name, expr)
        }
      } else if (namespace) {
        const name = propertyName(namespace.namedChildren[0] ?? null)
        if (name) this.#exports.push({ name, expr: { k: "module", module: at } })
      } else this.#stars.push(at)
      return
    }
    if (clause) {
      for (const entry of clause.namedChildren) {
        const name = field(entry, "name")
        if (!name) continue
        // The name may be a value, a type or both; whichever is declared is meant.
        const expr = this.#either(name.text, ctx.scope)
        const exported = propertyName(field(entry, "alias") ?? name)!
        if (ctx.namespace) {
          ctx.namespace.members ??= new Map()
          ctx.namespace.members.set(exported, { alias: expr })
        } else this.#exports.push({ name: exported, expr })
        this.#mention(ctx, "exports", name, expr)
      }
      return
    }
    const isDefault = (node.children ?? []).some((child) => child.type === "default")
    const declaration = field(node, "declaration")
    // `export = x` has neither field.
    const value =
      field(node, "value") ??
      (declaration ? null : (node.namedChildren.find((child) => child.type !== "comment") ?? null))
    if (!isDefault && declaration) {
      for (const child of node.namedChildren)
        if (child.type === "decorator") this.#visit(child, ctx)
      this.#visit(declaration, { ...ctx, exported: true })
      return
    }
    const target = declaration ?? value
    if (!target) return
    this.#exportDefault(target, ctx)
  }

  #exportDefault(target: TreeNode, ctx: Context) {
    const inner = unwrap(target)
    const plain = { ...ctx, exported: false }
    let binding: Binding | null = null
    const expose = (declared: Binding) => (binding = declared)
    if (
      inner.type === "function_declaration" ||
      inner.type === "generator_function_declaration" ||
      inner.type === "function_signature" ||
      FUNCTION_VALUES.has(inner.type)
    )
      this.#functionDeclaration(inner, plain, expose)
    else if (
      inner.type === "class" ||
      inner.type === "class_declaration" ||
      inner.type === "abstract_class_declaration"
    )
      this.#classDeclaration(inner, plain, expose)
    else if (inner.type === "interface_declaration") {
      this.#visit(inner, plain)
      const name = field(inner, "name")?.text
      if (name) binding = ctx.scope.types.get(name) ?? null
    } else {
      this.#visit(target, plain)
      const expr =
        inner.type === "identifier" ? this.#either(inner.text, ctx.scope) : this.#expr(inner, ctx)
      this.#exports.push({ name: "default", expr })
      return
    }
    if (binding) this.#exports.push({ name: "default", expr: { k: "binding", binding } })
  }

  // ---- declarations ----

  #functionDeclaration(node: TreeNode, ctx: Context, expose: ((binding: Binding) => void) | null) {
    const name = field(node, "name")?.text ?? "default"
    const whole = this.#statement(node)
    const isSignature = node.type === "function_signature"
    const earlier = ctx.scope.values.get(name)
    let binding: Binding
    if (earlier?.overload && earlier.node !== undefined) {
      binding = earlier
      // The implementation is where the code is; overloads only add to its type.
      if (!isSignature)
        Object.assign(this.#nodes[earlier.node]!, {
          ...this.#describe(whole, node, node),
          docstring: this.#nodes[earlier.node]!.docstring ?? commentAbove(whole, this.#source),
        })
      binding.overload = isSignature
    } else {
      const index = this.#symbol(ctx, "function", name, whole, node)
      binding = this.#bound(index, { overload: isSignature })
      if (field(node, "name")) this.#declare(ctx, name, binding, "values")
    }
    expose?.(binding)
    this.#functionBody(node, ctx, binding)
  }

  /** Walk a function that is a symbol of its own. */
  #functionBody(node: TreeNode, ctx: Context, binding: Binding, self: Binding | null = null) {
    const index = binding.node!
    const returns = this.#function(
      node,
      { ...ctx, container: index, prefix: this.#nodes[index]!.qualified_name, self },
      {}
    )
    if (returns && !binding.returns) binding.returns = returns
  }

  /**
   * Declare a function's parameters and walk its body. Resolves to what the
   * function returns, when that is written down: its declared type, else the
   * one expression it returns.
   */
  #function(
    node: TreeNode,
    ctx: Context,
    { parameters = [], owner }: { parameters?: readonly Expr[]; owner?: Binding }
  ): Expr | null {
    const returned: Expr[] = []
    const inner: Context = {
      ...ctx,
      scope: this.#scope(ctx.scope),
      topLevel: false,
      exported: false,
      namespace: null,
      returned,
    }
    if (node.type === "function_expression" || node.type === "generator_function") {
      const name = field(node, "name")
      if (name) inner.scope.values.set(name.text, {})
    }
    this.#typeParameters(node, inner)
    const single = field(node, "parameter")
    if (single) this.#pattern(single, inner, parameters[0] ?? null, null, inner.scope)
    const list = field(node, "parameters")
    let position = 0
    for (const parameter of list?.namedChildren ?? []) {
      if (parameter.type === "comment") continue
      this.#parameter(parameter, inner, parameters[position] ?? null, owner)
      position += 1
    }
    const type = field(node, "return_type")
    if (type) this.#visit(type, inner)
    const body = field(node, "body")
    if (body) {
      if (body.type === "statement_block") this.#children(body, inner)
      else this.#returned(body, inner)
    }
    if (type) return this.#instanceOf(this.#typeExpr(type, inner.scope))
    const isGenerator =
      node.type === "generator_function" || node.type === "generator_function_declaration"
    return !isGenerator && returned.length === 1 ? returned[0]! : null
  }

  #returned(value: TreeNode, ctx: Context) {
    ctx.returned?.push(this.#expr(value, ctx))
    const inner = unwrap(value)
    // A returned object is what the function builds: its functions are symbols.
    if (inner.type === "object") {
      this.#object(inner, ctx, ctx.container !== 0)
      this.#wrappingTypes(value, ctx)
    } else this.#visit(value, ctx)
  }

  /** The types in `x as T` when `x` itself has been walked already. */
  #wrappingTypes(value: TreeNode, ctx: Context) {
    for (let current = value; ;) {
      const [inner, ...types] = current.namedChildren.filter((child) => child.type !== "comment")
      if (current.type === "as_expression" || current.type === "satisfies_expression")
        for (const type of types) this.#visit(type, ctx)
      else if (
        current.type !== "parenthesized_expression" &&
        current.type !== "non_null_expression"
      )
        return
      if (!inner) return
      current = inner
    }
  }

  #typeParameters(node: TreeNode, ctx: Context) {
    const list = field(node, "type_parameters")
    if (!list) return
    for (const parameter of list.namedChildren) {
      const name = field(parameter, "name")
      if (!name) continue
      const constraint = field(parameter, "constraint")?.namedChildren[0]
      ctx.scope.types.set(name.text, {
        ...(constraint ? { alias: this.#typeExpr(constraint, ctx.scope) } : {}),
      })
    }
    for (const parameter of list.namedChildren)
      for (const child of parameter.namedChildren)
        if (child.type !== "type_identifier") this.#visit(child, ctx)
  }

  #parameter(node: TreeNode, ctx: Context, given: Expr | null, owner: Binding | undefined) {
    const pattern = field(node, "pattern") ?? (node.type === "identifier" ? node : null)
    const type = field(node, "type")
    const typed = type ? this.#instanceOf(this.#typeExpr(type, ctx.scope)) : null
    if (type) this.#visit(type, ctx)
    for (const child of node.namedChildren) if (child.type === "decorator") this.#visit(child, ctx)
    const value = field(node, "value")
    if (value) this.#visit(value, ctx)
    if (!pattern) return
    if (pattern.type === "this") {
      ctx.self = typed ? { type: typed } : null
      return
    }
    this.#pattern(pattern, ctx, given, typed, ctx.scope)
    // `constructor(private readonly store: Store)` declares a property too.
    const isProperty = (node.children ?? []).some(
      (child) => child.type === "accessibility_modifier" || child.type === "readonly"
    )
    if (isProperty && owner && pattern.type === "identifier")
      owner.members?.set(pattern.text, typed ? { type: typed } : {})
  }

  /**
   * Bind the names in a destructuring pattern. `from` is what is taken apart;
   * `typed` its declared type, which wins.
   */
  #pattern(
    pattern: TreeNode,
    ctx: Context,
    from: Expr | null,
    typed: Expr | null,
    scope: Scope,
    property?: string,
    bind?: (name: TreeNode, binding: Binding) => void
  ): void {
    const source = typed ?? from
    switch (pattern.type) {
      case "identifier":
      case "shorthand_property_identifier_pattern": {
        const name = pattern.text
        const binding: Binding = {
          ...(source ? (typed ? { type: typed } : { alias: source }) : {}),
          ...(property ? { property } : {}),
        }
        if (bind) bind(pattern, binding)
        else scope.values.set(name, binding)
        return
      }
      case "assignment_pattern":
      case "object_assignment_pattern": {
        const left = field(pattern, "left")
        const right = field(pattern, "right")
        if (left) this.#pattern(left, ctx, from, typed, scope, property, bind)
        if (right) this.#visit(right, ctx)
        return
      }
      case "object_pattern":
        for (const child of pattern.namedChildren) {
          if (child.type === "comment") continue
          if (child.type === "rest_pattern") {
            this.#pattern(child, ctx, null, null, scope, undefined, bind)
            continue
          }
          const target = child.type === "pair_pattern" ? field(child, "value") : child
          const named =
            child.type === "pair_pattern"
              ? field(child, "key")
              : child.type === "object_assignment_pattern"
                ? field(child, "left")
                : child
          if (!target || !named) continue
          if (named.type === "computed_property_name") {
            this.#children(named, ctx)
            this.#pattern(target, ctx, null, null, scope, undefined, bind)
            continue
          }
          const key = propertyName(named)!
          const taken: Expr | null = source ? { k: "member", of: source, name: key } : null
          this.#pattern(target, ctx, taken, null, scope, key, bind)
        }
        return
      case "array_pattern":
        for (const child of pattern.namedChildren)
          if (child.type !== "comment")
            this.#pattern(
              child,
              ctx,
              source ? { k: "element", of: source } : null,
              null,
              scope,
              undefined,
              bind
            )
        return
      case "rest_pattern": {
        const rest = pattern.namedChildren[0]
        if (rest) this.#pattern(rest, ctx, null, null, scope, undefined, bind)
        return
      }
      default:
        // `[a.b] = …`: an assignment target, not a declaration.
        this.#visit(pattern, ctx)
    }
  }

  #variables(node: TreeNode, ctx: Context) {
    const isConstant = field(node, "kind")?.text === "const"
    const declarators = node.namedChildren.filter((child) => child.type === "variable_declarator")
    const statement = this.#statement(node)
    for (const declarator of declarators) {
      const name = field(declarator, "name")
      if (!name) continue
      // Alone in its statement, a declaration is the whole statement.
      const whole = declarators.length === 1 ? statement : declarator
      this.#variable(declarator, name, whole, isConstant, node.type, ctx)
    }
  }

  #variable(
    declarator: TreeNode,
    name: TreeNode,
    whole: TreeNode,
    isConstant: boolean,
    declaration: string,
    ctx: Context
  ) {
    const type = field(declarator, "type")
    const value = field(declarator, "value")
    const typed = type ? this.#instanceOf(this.#typeExpr(type, ctx.scope)) : null
    const inner = value ? unwrap(value) : null
    const target: Context =
      declaration === "variable_declaration" ? { ...ctx, scope: ctx.scope.hoist } : ctx

    if (name.type === "identifier" && inner && FUNCTION_VALUES.has(inner.type)) {
      const index = this.#symbol(ctx, "function", name.text, whole, declarator, inner)
      const binding = this.#bound(index)
      this.#declare(target, name.text, binding, "values")
      if (type) this.#visit(type, { ...ctx, container: index })
      this.#functionBody(inner, ctx, binding, inner.type === "arrow_function" ? ctx.self : null)
      return
    }
    if (name.type === "identifier" && inner?.type === "class") {
      const index = this.#symbol(ctx, "class", name.text, whole, declarator)
      const binding = this.#bound(index)
      this.#declare(target, name.text, binding, "both")
      this.#classBody(inner, ctx, binding)
      return
    }

    // What the initializer is tells what a `const` is; a `let` may be given
    // something else later, but its type stays the initializer's.
    const given = value ? this.#expr(value, ctx) : null
    const meaning: Binding = typed
      ? { type: typed }
      : given
        ? isConstant
          ? { alias: given }
          : { type: { k: "instance", of: given } }
        : {}

    // `const x = require("./x")` is an import: x is declared elsewhere.
    const isDeclared = ctx.topLevel && (given?.k !== "module" || typed !== null || ctx.exported)
    if (name.type === "identifier") {
      if (!isDeclared) {
        this.#declare(target, name.text, meaning, "values")
        if (type) this.#visit(type, ctx)
        // The code of an initializer runs in the function around it.
        if (value) this.#visit(value, ctx)
        return
      }
      const kind = isConstant ? "constant" : "variable"
      const index = this.#symbol(ctx, kind, name.text, whole, declarator)
      this.#declare(target, name.text, this.#bound(index, meaning), "values")
      const own = {
        ...ctx,
        container: index,
        prefix: this.#nodes[index]!.qualified_name,
        topLevel: false,
        exported: false,
      }
      if (type) this.#visit(type, own)
      if (value && inner?.type === "object") {
        this.#object(inner, own, true)
        this.#wrappingTypes(value, own)
      } else if (value) this.#visit(value, own)
      return
    }

    const bind = (at: TreeNode, binding: Binding) => {
      if (!isDeclared) return this.#declare(target, at.text, binding, "values")
      const kind = isConstant ? "constant" : "variable"
      const index = this.#symbol(ctx, kind, at.text, whole, declarator)
      this.#declare(target, at.text, this.#bound(index, binding), "values")
    }
    this.#pattern(
      name,
      ctx,
      isConstant || typed ? given : null,
      typed,
      target.scope,
      undefined,
      bind
    )
    if (type) this.#visit(type, ctx)
    if (value) this.#visit(value, { ...ctx, topLevel: false, exported: false })
  }

  #classDeclaration(node: TreeNode, ctx: Context, expose: ((binding: Binding) => void) | null) {
    const name = field(node, "name")
    const isStatement = node.type !== "class" || expose !== null
    if (!name && !expose) {
      // An anonymous class expression has no name to be found by.
      this.#classBody(node, ctx, { members: new Map() })
      return
    }
    const whole = isStatement ? this.#statement(node) : node
    const index = this.#symbol(ctx, "class", name?.text ?? "default", whole, node)
    const binding = this.#bound(index)
    if (name && isStatement) this.#declare(ctx, name.text, binding, "both")
    expose?.(binding)
    this.#classBody(node, ctx, binding)
  }

  #classBody(node: TreeNode, ctx: Context, binding: Binding) {
    binding.members ??= new Map()
    const inner: Context = {
      ...ctx,
      scope: this.#scope(ctx.scope, false),
      container: binding.node ?? ctx.container,
      prefix: binding.node === undefined ? ctx.prefix : this.#nodes[binding.node]!.qualified_name,
      self: binding,
      topLevel: false,
      exported: false,
      namespace: null,
      returned: null,
    }
    const name = field(node, "name")
    if (name) {
      inner.scope.values.set(name.text, binding)
      inner.scope.types.set(name.text, binding)
    }
    this.#typeParameters(node, inner)
    for (const child of node.namedChildren) {
      if (child.type === "decorator") this.#visit(child, inner)
      else if (child.type === "class_heritage") this.#heritage(child, inner, binding)
    }
    const body = field(node, "body")
    if (body) this.#members(body, inner, binding, binding.node !== undefined)
  }

  #heritage(node: TreeNode, ctx: Context, binding: Binding) {
    const clauses = node.namedChildren.some((child) => child.type.endsWith("_clause"))
      ? node.namedChildren
      : // The JavaScript grammar puts the expression directly in the heritage.
        [node]
    for (const clause of clauses) {
      if (clause.type === "implements_clause") {
        for (const type of clause.namedChildren) this.#base(type, ctx, binding, "implements")
        continue
      }
      const value = field(clause, "value") ?? clause.namedChildren[0]
      if (value) {
        const base = this.#expr(value, ctx)
        const isName = value.type === "identifier" || value.type === "member_expression"
        if (isName) this.#mention(ctx, "extends", value, base)
        else this.#visit(value, ctx)
        ;(binding.bases ??= []).push(base)
      }
      const args = field(clause, "type_arguments")
      if (args) this.#visit(args, ctx)
    }
  }

  /** One type a class or interface builds on, with its type arguments. */
  #base(type: TreeNode, ctx: Context, binding: Binding, kind: "extends" | "implements") {
    const name = type.type === "generic_type" ? field(type, "name") : type
    if (!name) return
    const base = this.#typeExpr(name, ctx.scope)
    this.#mention(ctx, kind, name, base)
    // `implements` says what a class must have, not where it gets it from.
    if (kind === "extends") (binding.bases ??= []).push(base)
    const args = type.type === "generic_type" ? field(type, "type_arguments") : null
    if (args) this.#visit(args, ctx)
  }

  /** The members of a class, an interface or an object type; `named` makes methods symbols. */
  #members(body: TreeNode, ctx: Context, owner: Binding, named: boolean) {
    const members = (owner.members ??= new Map())
    for (const child of body.namedChildren) {
      const name = propertyName(field(child, "name"))
      switch (child.type) {
        case "method_definition":
        case "method_signature":
        case "abstract_method_signature": {
          if (!name || !named) {
            if (child.type === "method_definition") this.#function(child, ctx, { owner })
            else this.#signature(child, ctx)
            if (name && !members.has(name)) members.set(name, {})
            break
          }
          this.#method(child, name, ctx, owner)
          break
        }
        case "public_field_definition":
        case "field_definition": {
          for (const part of child.namedChildren)
            if (part.type === "decorator") this.#visit(part, ctx)
          const type = field(child, "type")
          const value = field(child, "value")
          const inner = value ? unwrap(value) : null
          if (type) this.#visit(type, ctx)
          if (name && named && inner && FUNCTION_VALUES.has(inner.type)) {
            const index = this.#symbol(ctx, "method", name, child, child, inner)
            const binding = this.#bound(index)
            members.set(name, binding)
            this.#functionBody(inner, ctx, binding, ctx.self)
            break
          }
          if (name) {
            const typed = type ? this.#instanceOf(this.#typeExpr(type, ctx.scope)) : null
            const given: Expr | null = value ? { k: "instance", of: this.#expr(value, ctx) } : null
            members.set(name, typed ? { type: typed } : given ? { type: given } : {})
          } else this.#computedName(child, ctx)
          if (value) this.#visit(value, ctx)
          break
        }
        case "property_signature": {
          const type = field(child, "type")
          if (type) this.#visit(type, ctx)
          if (name)
            members.set(
              name,
              type ? { type: this.#instanceOf(this.#typeExpr(type, ctx.scope)) } : {}
            )
          break
        }
        default:
          this.#visit(child, ctx)
      }
    }
  }

  #method(node: TreeNode, name: string, ctx: Context, owner: Binding) {
    this.#computedName(node, ctx)
    const members = owner.members!
    const earlier = members.get(name)
    const hasBody = node.type === "method_definition"
    let binding: Binding
    if (earlier?.overload && earlier.node !== undefined) {
      binding = earlier
      if (hasBody)
        Object.assign(this.#nodes[earlier.node]!, {
          ...this.#describe(node, node, node),
          docstring: this.#nodes[earlier.node]!.docstring ?? commentAbove(node, this.#source),
        })
      binding.overload = !hasBody
    } else {
      binding = this.#bound(this.#symbol(ctx, "method", name, node, node), { overload: !hasBody })
      if (!earlier) members.set(name, binding)
    }
    const index = binding.node!
    const inner = { ...ctx, container: index, prefix: this.#nodes[index]!.qualified_name }
    const returns = hasBody
      ? this.#function(node, inner, { owner })
      : this.#signatureReturns(node, inner)
    if (returns && !binding.returns) binding.returns = returns
  }

  /** `[expr]` as a property name is code of its own. */
  #computedName(node: TreeNode, ctx: Context) {
    const name = field(node, "name")
    if (name?.type === "computed_property_name") this.#children(name, ctx)
  }

  /** The types of a function that has no body; its parameters name nothing. */
  #signature(node: TreeNode, ctx: Context) {
    this.#signatureReturns(node, ctx)
  }

  #signatureReturns(node: TreeNode, ctx: Context): Expr | null {
    const inner = this.#block(ctx)
    this.#typeParameters(node, inner)
    const parameters = field(node, "parameters")
    if (parameters) this.#children(parameters, inner)
    const returns = field(node, "return_type") ?? field(node, "type")
    if (!returns) return null
    this.#visit(returns, inner)
    return this.#instanceOf(this.#typeExpr(returns, inner.scope))
  }

  #interface(node: TreeNode, ctx: Context) {
    const name = field(node, "name")?.text
    if (!name) return
    const index = this.#symbol(ctx, "interface", name, this.#statement(node), node)
    const binding = this.#bound(index, { members: new Map() })
    this.#declare(ctx, name, binding, "types")
    const inner = this.#typeContext(ctx, index)
    this.#typeParameters(node, inner)
    for (const child of node.namedChildren)
      if (child.type === "extends_type_clause" || child.type === "extends_clause")
        for (const type of child.namedChildren) this.#base(type, inner, binding, "extends")
    const body = field(node, "body")
    if (body) this.#members(body, inner, binding, true)
  }

  #typeAlias(node: TreeNode, ctx: Context) {
    const name = field(node, "name")?.text
    if (!name) return
    const index = this.#symbol(ctx, "type_alias", name, this.#statement(node), node)
    const binding = this.#bound(index)
    this.#declare(ctx, name, binding, "types")
    const inner = this.#typeContext(ctx, index)
    this.#typeParameters(node, inner)
    const value = field(node, "value")
    if (!value) return
    if (value.type === "object_type") {
      this.#members(value, inner, binding, true)
      return
    }
    this.#visit(value, inner)
    binding.bases = [this.#typeExpr(value, inner.scope)]
  }

  #typeContext(ctx: Context, index: number): Context {
    return {
      ...this.#block(ctx),
      container: index,
      prefix: this.#nodes[index]!.qualified_name,
      self: null,
      namespace: null,
    }
  }

  #enum(node: TreeNode, ctx: Context) {
    const name = field(node, "name")?.text
    if (!name) return
    const index = this.#symbol(ctx, "enum", name, this.#statement(node), node)
    this.#declare(ctx, name, this.#bound(index, { isEnum: true }), "both")
    const inner = this.#typeContext(ctx, index)
    for (const member of field(node, "body")?.namedChildren ?? []) {
      const value = field(member, "value")
      if (value) this.#visit(value, inner)
    }
  }

  #namespace(node: TreeNode, ctx: Context) {
    const name = field(node, "name")
    const body = field(node, "body")
    if (!name) return
    const text = propertyName(name)!
    const index = this.#symbol(ctx, "namespace", text, this.#statement(node), node)
    const binding = this.#bound(index, { members: new Map() })
    // `declare module "x"` describes another module: nothing here is called "x".
    if (name.type !== "string") this.#declare(ctx, text, binding, "both")
    if (!body) return
    this.#children(body, {
      ...ctx,
      scope: this.#scope(ctx.scope),
      container: index,
      prefix: this.#nodes[index]!.qualified_name,
      self: null,
      topLevel: true,
      exported: false,
      namespace: binding,
    })
  }

  // ---- statements and expressions ----

  #forIn(node: TreeNode, ctx: Context) {
    const inner = this.#block(ctx)
    const left = field(node, "left")
    const right = field(node, "right")
    if (right) this.#visit(right, ctx)
    if (left) {
      if (field(node, "kind"))
        this.#pattern(
          left,
          inner,
          right ? { k: "element", of: this.#expr(right, ctx) } : null,
          null,
          inner.scope
        )
      else this.#visit(left, ctx)
    }
    const body = field(node, "body")
    if (body) this.#visit(body, inner)
  }

  #catch(node: TreeNode, ctx: Context) {
    const inner = this.#block(ctx)
    const parameter = field(node, "parameter")
    if (parameter) this.#pattern(parameter, inner, null, null, inner.scope)
    const type = field(node, "type")
    if (type) this.#visit(type, inner)
    const body = field(node, "body")
    if (body) this.#visit(body, inner)
  }

  /** `a.b.c` as a value: what it names, and the object it is read from. */
  #memberExpression(node: TreeNode, ctx: Context) {
    const object = field(node, "object")
    const property = field(node, "property")
    if (!object) return
    const isImportType = object.type === "call_expression" && this.#importedModule(object) !== null
    this.#mention(
      ctx,
      isImportType && node.parent?.type.includes("type") ? "types" : "references",
      property ?? node,
      this.#expr(node, ctx)
    )
    this.#receiver(object, ctx)
  }

  /** The object of a member access, down to where the chain starts. */
  #receiver(node: TreeNode, ctx: Context) {
    const inner = unwrap(node)
    if (inner !== node) this.#wrappingTypes(node, ctx)
    if (inner.type === "this" || inner.type === "super") return
    this.#visit(inner, ctx)
  }

  #call(node: TreeNode, ctx: Context) {
    const callee = calleeOf(node)
    const args = field(node, "arguments")
    const types = field(node, "type_arguments")
    if (types) this.#visit(types, ctx)
    if (!callee) {
      if (args) this.#visit(args, ctx)
      return
    }
    if (this.#importedModule(node) !== null) return
    const inner = unwrap(callee)
    let given: Expr | null = null
    if (inner.type === "member_expression") {
      const object = field(inner, "object")
      const property = field(inner, "property")
      this.#mention(ctx, "calls", property ?? inner, this.#expr(inner, ctx))
      if (object) {
        this.#receiver(object, ctx)
        // `load().then((loaded) => …)`: the callback is handed what was loaded.
        if (property?.text === "then") given = this.#expr(object, ctx)
      }
    } else if (inner.type === "identifier" || inner.type === "super") {
      this.#mention(ctx, "calls", inner, this.#expr(inner, ctx))
    } else this.#visit(callee, ctx)
    if (!args) return
    if (args.type !== "arguments") return this.#visit(args, ctx)
    for (const argument of args.namedChildren) {
      const value = unwrap(argument)
      if (given && FUNCTION_VALUES.has(value.type)) {
        this.#function(value, ctx, { parameters: [given] })
        given = null
      } else this.#visit(argument, ctx)
    }
  }

  /** The module `import("./x")` or `require("./x")` loads, or null for any other call. */
  #importedModule(call: TreeNode): number | null {
    const callee = field(call, "function")
    const isLoad =
      callee?.type === "import" || (callee?.type === "identifier" && callee.text === "require")
    if (!isLoad) return null
    const args = field(call, "arguments")?.namedChildren.filter((child) => child.type !== "comment")
    const specifier = args?.[0]?.type === "string" ? propertyName(args[0]) : null
    return specifier ? this.#module(specifier) : null
  }

  #new(node: TreeNode, ctx: Context) {
    const callee = field(node, "constructor")
    if (callee) {
      const inner = unwrap(callee)
      if (inner.type === "identifier") this.#mention(ctx, "calls", inner, this.#expr(inner, ctx))
      else if (inner.type === "member_expression") {
        const object = field(inner, "object")
        this.#mention(ctx, "calls", field(inner, "property") ?? inner, this.#expr(inner, ctx))
        if (object) this.#receiver(object, ctx)
      } else this.#visit(callee, ctx)
    }
    for (const child of node.namedChildren)
      if (child.type === "type_arguments" || child.type === "arguments") this.#visit(child, ctx)
  }

  /** The binding that collects the members of the object at `node`. */
  #object_(node: TreeNode): Binding {
    let binding = this.#objects.get(node.id!)
    if (!binding) {
      binding = { members: new Map() }
      this.#objects.set(node.id!, binding)
    }
    return binding
  }

  /**
   * An object literal. With `named`, it is the value of a symbol or what a
   * function builds, and the functions in it are symbols below that one.
   */
  #object(node: TreeNode, ctx: Context, named: boolean) {
    const binding = this.#object_(node)
    if (named) binding.owner = ctx.container
    const members = binding.members!
    const inner = { ...ctx, self: binding, topLevel: false, exported: false }
    for (const child of node.namedChildren) {
      if (child.type === "shorthand_property_identifier") {
        members.set(child.text, { alias: this.#name(child.text, ctx.scope, false) })
        this.#visit(child, ctx)
      } else if (child.type === "spread_element") {
        const spread = child.namedChildren[0]
        if (spread) (binding.bases ??= []).push(this.#expr(spread, ctx))
        this.#children(child, ctx)
      } else if (child.type === "method_definition") {
        const name = propertyName(field(child, "name"))
        if (named && name) this.#method(child, name, inner, binding)
        else {
          this.#computedName(child, ctx)
          this.#function(child, inner, {})
          if (name) members.set(name, {})
        }
      } else if (child.type === "pair") this.#pair(child, ctx, inner, members, named)
      else this.#visit(child, ctx)
    }
  }

  #pair(
    node: TreeNode,
    ctx: Context,
    inner: Context,
    members: Map<string, Binding>,
    named: boolean
  ) {
    const key = field(node, "key")
    const value = field(node, "value")
    if (!key || !value) return
    if (key.type === "computed_property_name") this.#children(key, ctx)
    const name = key.type === "computed_property_name" ? null : propertyName(key)
    const held = unwrap(value)
    if (named && name && FUNCTION_VALUES.has(held.type)) {
      const binding = this.#bound(this.#symbol(ctx, "method", name, node, node, held))
      members.set(name, binding)
      this.#functionBody(held, ctx, binding, held.type === "arrow_function" ? ctx.self : inner.self)
      return
    }
    if (named && name && held.type === "object" && holdsFunctions(held)) {
      // A group of functions is a symbol, so that theirs do not mix with its siblings'.
      const index = this.#symbol(ctx, "constant", name, node, node)
      members.set(name, this.#bound(index, { alias: { k: "object", id: held.id! } }))
      const own = { ...ctx, container: index, prefix: this.#nodes[index]!.qualified_name }
      this.#object(held, own, true)
      this.#wrappingTypes(value, own)
      return
    }
    if (name) members.set(name, { alias: this.#expr(value, ctx) })
    this.#visit(value, ctx)
  }

  #assignment(node: TreeNode, ctx: Context) {
    const left = field(node, "left")
    const right = field(node, "right")
    if (this.#language === "javascript" && ctx.container === 0 && left && right) {
      const exported = this.#commonJsExport(left)
      if (exported !== null) return this.#exportCommonJs(exported, right, node, ctx)
    }
    if (left) {
      if (left.type === "object_pattern" || left.type === "array_pattern") this.#targets(left, ctx)
      else this.#visit(left, ctx)
    }
    if (right) this.#visit(right, ctx)
  }

  /** Names assigned to by destructuring: used here, declared elsewhere. */
  #targets(pattern: TreeNode, ctx: Context) {
    this.#pattern(pattern, ctx, null, null, ctx.scope, undefined, (at) =>
      this.#mention(ctx, "references", at, this.#name(at.text, ctx.scope, false))
    )
  }

  /** The name `exports.x = …` exports, "" for `module.exports = …`, or null. */
  #commonJsExport(left: TreeNode): string | null {
    if (left.type !== "member_expression") return null
    const text = left.text
    if (text === "module.exports") return ""
    const object = field(left, "object")?.text
    return object === "exports" || object === "module.exports"
      ? (field(left, "property")?.text ?? null)
      : null
  }

  #exportCommonJs(name: string, value: TreeNode, whole: TreeNode, ctx: Context) {
    const held = unwrap(value)
    if (FUNCTION_VALUES.has(held.type)) {
      const own = field(held, "name")?.text
      const index = this.#symbol(ctx, "function", name || own || "default", whole, held)
      const binding = this.#bound(index)
      this.#exports.push({ name: name || "default", expr: { k: "binding", binding } })
      this.#functionBody(held, ctx, binding)
      return
    }
    this.#visit(value, ctx)
    const expr = this.#expr(value, ctx)
    this.#exports.push({ name: name || "default", expr })
    if (name || held.type !== "object") return
    for (const [member, binding] of this.#object_(held).members!)
      this.#exports.push({ name: member, expr: { k: "binding", binding } })
  }

  #jsx(node: TreeNode, ctx: Context) {
    const name = field(node, "name")
    // A lower-case element is the platform's.
    if (name?.type === "member_expression") {
      const object = field(name, "object")
      this.#mention(ctx, "renders", field(name, "property") ?? name, this.#expr(name, ctx))
      if (object) this.#receiver(object, ctx)
    } else if (name?.type === "identifier" && !/^[a-z]/.test(name.text))
      this.#mention(ctx, "renders", name, this.#expr(name, ctx))
    for (const child of node.namedChildren) if (child.id !== name?.id) this.#visit(child, ctx)
  }

  #indexSignature(node: TreeNode, ctx: Context) {
    const inner = this.#block(ctx)
    for (const child of node.namedChildren) {
      if (child.type === "mapped_type_clause") {
        const name = field(child, "name")
        if (name) inner.scope.types.set(name.text, {})
        for (const part of child.namedChildren) if (part.id !== name?.id) this.#visit(part, inner)
      } else if (child.type !== "identifier") this.#visit(child, inner)
    }
  }

  // ---- expressions as places to look ----

  /** The module a name stands for where the grammar could not read the import (`ReadableSource`). */
  #typeImport(node: TreeNode): Expr | null {
    const specifier = this.#typeImports.get(node.startIndex)
    return specifier === undefined ? null : { k: "module", module: this.#module(specifier) }
  }

  #name(name: string, scope: Scope, types: boolean): Expr {
    return { k: "name", name, types, scope }
  }

  /** A name that may be declared as a value, as a type, or as both. */
  #either(name: string, scope: Scope): Expr {
    return { k: "all", of: [this.#name(name, scope, false), this.#name(name, scope, true)] }
  }

  #instanceOf(type: Expr): Expr {
    return type.k === "typeof" ? type.of : { k: "instance", of: type }
  }

  #expr(node: TreeNode, ctx: Context): Expr {
    switch (node.type) {
      case "identifier":
      case "shorthand_property_identifier":
        return this.#typeImport(node) ?? this.#name(node.text, ctx.scope, false)
      case "nested_identifier":
      case "member_expression": {
        const object = field(node, "object")
        const property = field(node, "property")
        if (!object || !property) return UNKNOWN_EXPR
        return { k: "member", of: this.#expr(object, ctx), name: property.text }
      }
      case "subscript_expression": {
        const object = field(node, "object")
        const index = field(node, "index")
        if (!object || !index) return UNKNOWN_EXPR
        const of = this.#expr(object, ctx)
        return index.type === "string"
          ? { k: "member", of, name: propertyName(index)! }
          : { k: "element", of }
      }
      case "this":
        return ctx.self ? { k: "binding", binding: ctx.self } : UNKNOWN_EXPR
      case "super":
        return ctx.self ? { k: "super", self: ctx.self } : UNKNOWN_EXPR
      case "parenthesized_expression":
      case "non_null_expression":
      case "await_expression": {
        const inner = node.namedChildren.find((child) => child.type !== "comment")
        return inner ? this.#expr(inner, ctx) : UNKNOWN_EXPR
      }
      case "as_expression":
      case "satisfies_expression": {
        const [value, type] = node.namedChildren.filter((child) => child.type !== "comment")
        if (!value) return UNKNOWN_EXPR
        // `as const` names no type, and `satisfies` leaves the value's own.
        return type && node.type === "as_expression"
          ? this.#instanceOf(this.#typeExpr(type, ctx.scope))
          : this.#expr(value, ctx)
      }
      case "call_expression": {
        const at = this.#importedModule(node)
        if (at !== null) return { k: "module", module: at }
        const callee = calleeOf(node)
        if (!callee) return UNKNOWN_EXPR
        if (callee.type === "member_expression" && callee.text === "Object.freeze") {
          const frozen = field(node, "arguments")?.namedChildren[0]
          return frozen ? this.#expr(frozen, ctx) : UNKNOWN_EXPR
        }
        return { k: "call", callee: this.#expr(callee, ctx) }
      }
      case "new_expression": {
        const callee = field(node, "constructor")
        return callee ? { k: "instance", of: this.#expr(callee, ctx) } : UNKNOWN_EXPR
      }
      case "object":
        return { k: "object", id: node.id! }
      case "assignment_expression": {
        const right = field(node, "right")
        return right ? this.#expr(right, ctx) : UNKNOWN_EXPR
      }
      case "binary_expression": {
        const operator = field(node, "operator")?.text
        // `a ?? b` is one of its sides; every other operator gives a plain value.
        return operator === "??" || operator === "||" || operator === "&&"
          ? UNKNOWN_EXPR
          : EXTERNAL_EXPR
      }
      default:
        return LITERALS.has(node.type) ? EXTERNAL_EXPR : UNKNOWN_EXPR
    }
  }

  #typeExpr(node: TreeNode, scope: Scope): Expr {
    switch (node.type) {
      case "type_annotation":
      case "parenthesized_type":
      case "readonly_type": {
        const inner = node.namedChildren.find((child) => child.type !== "comment")
        return inner ? this.#typeExpr(inner, scope) : UNKNOWN_EXPR
      }
      case "identifier":
      case "type_identifier":
        return this.#name(node.text, scope, true)
      case "nested_type_identifier": {
        const qualifier = field(node, "module")
        const name = field(node, "name")
        if (!qualifier || !name) return UNKNOWN_EXPR
        return { k: "member", of: this.#qualifier(qualifier, scope), name: name.text }
      }
      case "generic_type": {
        const name = field(node, "name")
        if (!name) return UNKNOWN_EXPR
        const first = field(node, "type_arguments")?.namedChildren[0]
        if (first && name.type === "type_identifier") {
          if (TRANSPARENT_TYPES.has(name.text)) return this.#typeExpr(first, scope)
          if (name.text === "ReturnType") {
            const callee = this.#typeExpr(first, scope)
            return callee.k === "typeof"
              ? { k: "typeof", of: { k: "call", callee: callee.of } }
              : UNKNOWN_EXPR
          }
        }
        return this.#typeExpr(name, scope)
      }
      case "union_type": {
        const parts = this.#flatten(node, "union_type").filter(
          (part) => part.type !== "literal_type" || !/^(null|undefined)$/.test(part.text)
        )
        return parts.length === 1 ? this.#typeExpr(parts[0]!, scope) : UNKNOWN_EXPR
      }
      case "intersection_type":
        return {
          k: "all",
          of: this.#flatten(node, "intersection_type").map((part) => this.#typeExpr(part, scope)),
        }
      case "type_query": {
        const target = node.namedChildren[0]
        return target ? { k: "typeof", of: this.#qualifier(target, scope) } : UNKNOWN_EXPR
      }
      case "lookup_type": {
        const [object, index] = node.namedChildren
        const key = index?.namedChildren[0]
        if (!object || key?.type !== "string") return UNKNOWN_EXPR
        return {
          k: "typeof",
          of: {
            k: "member",
            of: this.#instanceOf(this.#typeExpr(object, scope)),
            name: propertyName(key)!,
          },
        }
      }
      case "object_type":
        return { k: "object", id: node.id! }
      case "member_expression":
      case "call_expression":
        return this.#qualifier(node, scope)
      case "predefined_type":
        // These say that nothing is known, not that there is nothing to know.
        return /^(any|unknown|object)$/.test(node.text) ? UNKNOWN_EXPR : EXTERNAL_EXPR
      default:
        return BUILT_IN_TYPES.has(node.type) ? EXTERNAL_EXPR : UNKNOWN_EXPR
    }
  }

  /** `a.b.c` or `import("./x").y` where only names are allowed. */
  #qualifier(node: TreeNode, scope: Scope): Expr {
    if (node.type === "identifier" || node.type === "type_identifier")
      return this.#typeImport(node) ?? this.#either(node.text, scope)
    if (node.type === "call_expression") {
      const at = this.#importedModule(node)
      return at === null ? UNKNOWN_EXPR : { k: "module", module: at }
    }
    const object = field(node, "object") ?? field(node, "module")
    const property = field(node, "property") ?? field(node, "name")
    if (!object || !property) return UNKNOWN_EXPR
    return { k: "member", of: this.#qualifier(object, scope), name: property.text }
  }

  /** `A | B | C` nests to the left; its parts, without the nesting. */
  #flatten(node: TreeNode, type: string): TreeNode[] {
    return node.namedChildren.flatMap((child) =>
      child.type === type ? this.#flatten(child, type) : child.type === "comment" ? [] : [child]
    )
  }

  // ---- looking names up ----

  #evaluate(expr: Expr, steps: number): Meaning {
    if (steps > MAX_STEPS) return UNKNOWN
    switch (expr.k) {
      case "name": {
        for (let scope: Scope | null = expr.scope; scope; scope = scope.parent) {
          const binding = (expr.types ? scope.types : scope.values).get(expr.name)
          if (binding) return this.#meaning(binding, steps + 1)
        }
        return EXTERNAL
      }
      case "binding":
        return this.#meaning(expr.binding, steps + 1)
      case "member":
        return this.#member(this.#evaluate(expr.of, steps + 1), expr.name, steps + 1)
      case "call": {
        const callee = this.#evaluate(expr.callee, steps + 1)
        if (callee.m === "import")
          return {
            ...callee,
            path: `${callee.path}${callee.member === null ? "" : `.${callee.member}`}()`,
            member: null,
            instance: true,
          }
        if (callee.m !== "symbol") return callee
        return callee.binding.returns
          ? this.#evaluate({ k: "instance", of: callee.binding.returns }, steps + 1)
          : UNKNOWN
      }
      case "element": {
        const of = this.#evaluate(expr.of, steps + 1)
        if (of.m === "import")
          return {
            ...of,
            path: `${of.path}${of.member === null ? "" : `.${of.member}`}[]`,
            member: null,
            instance: true,
          }
        return of.m === "external" ? of : UNKNOWN
      }
      case "instance": {
        const of = this.#evaluate(expr.of, steps + 1)
        return of.m === "symbol" || of.m === "import" ? { ...of, instance: true } : of
      }
      case "typeof":
        return this.#evaluate(expr.of, steps + 1)
      case "all": {
        let last: Meaning = EXTERNAL
        for (const part of expr.of) {
          const meaning = this.#evaluate(part, steps + 1)
          if (meaning.m === "symbol" || meaning.m === "import") return meaning
          if (meaning.m === "unknown") last = meaning
        }
        return last
      }
      case "module":
        return { m: "import", module: expr.module, path: "*", member: null, instance: false }
      case "object": {
        const binding = this.#objects.get(expr.id)
        return binding ? { m: "symbol", binding, instance: true } : UNKNOWN
      }
      case "super":
        return this.#firstBase(expr.self, steps + 1)
      case "external":
        return EXTERNAL
      case "unknown":
        return UNKNOWN
    }
  }

  #meaning(binding: Binding, steps: number): Meaning {
    if (binding.module !== undefined)
      return {
        m: "import",
        module: binding.module,
        path: binding.path!,
        member: null,
        instance: false,
      }
    if (binding.node !== undefined || binding.members) {
      return { m: "symbol", binding, instance: binding.node === undefined }
    }
    if (binding.type) return this.#evaluate(binding.type, steps)
    if (binding.alias) return this.#evaluate(binding.alias, steps)
    return UNKNOWN
  }

  #firstBase(binding: Binding, steps: number): Meaning {
    for (const base of binding.bases ?? []) return this.#evaluate(base, steps)
    return UNKNOWN
  }

  #member(of: Meaning, name: string, steps: number): Meaning {
    if (steps > MAX_STEPS) return UNKNOWN
    if (of.m === "import") {
      if (PROMISE_METHODS.has(name)) return EXTERNAL
      if (of.path === "*") return { ...of, path: name, instance: false }
      return of.member === null
        ? { ...of, member: name, instance: false }
        : { ...of, path: `${of.path}.${of.member}`, member: name, instance: false }
    }
    if (of.m !== "symbol") return of
    const { binding } = of
    if (binding.isEnum) return of
    const own = binding.members?.get(name)
    if (own) return this.#meaning(own, steps + 1)
    // A name for something else, a declared type, or what is inherited.
    const more = [binding.type ?? binding.alias, ...(binding.bases ?? [])]
    for (const expr of more) {
      if (!expr) continue
      const found = this.#member(this.#evaluate(expr, steps + 1), name, steps + 1)
      if (found.m !== "unknown") return found
    }
    return UNKNOWN
  }

  // ---- the result ----

  #relations(): ExtractedRelation[] {
    const relations: ExtractedRelation[] = []
    const seen = new Set<string>()
    for (const mention of this.#mentions) {
      const relation = this.#relation(mention)
      if (!relation) continue
      // A call is a place in the code; for every other kind once per symbol is enough.
      if (relation.kind !== "calls" && relation.kind !== "renders") {
        const key = [
          relation.source,
          relation.kind,
          relation.target ?? "",
          relation.module ?? "",
          relation.path ?? "",
          relation.member ?? "",
        ].join("\0")
        if (seen.has(key)) continue
        seen.add(key)
      }
      relations.push(relation)
    }
    return relations
  }

  #relation({ expr, ...at }: Mention): ExtractedRelation | null {
    const meaning = this.#evaluate(expr, 0)
    const isCall = at.kind === "calls" || at.kind === "renders"
    if (meaning.m === "external") return null
    if (meaning.m === "symbol") {
      const target = meaning.binding.node
      // A value of a type is not the type.
      if (target === undefined || meaning.instance) return isCall ? this.#uncertain(at, expr) : null
      // Recursion says nothing about who depends on whom.
      return target === at.source ? null : { ...at, target }
    }
    if (meaning.m === "import") {
      const { module, path: from, member, instance } = meaning
      if (isCall && instance) return { ...at, module, path: from, ...this.#handed(expr) }
      // The module as a whole is in `modules`; what a call gave is no symbol.
      if (!isCall && (instance || from === "*" || /[)\]]/.test(from))) return null
      return { ...at, module, path: from, ...(member === null ? {} : { member }) }
    }
    return isCall ? this.#uncertain(at, expr) : null
  }

  /** The name a call of an unknown value goes by. */
  #handed(expr: Expr): { member?: string; value?: string } {
    if (expr.k === "member") return { member: expr.name }
    if (expr.k !== "name") return {}
    for (let scope: Scope | null = expr.scope; scope; scope = scope.parent) {
      const binding = scope.values.get(expr.name)
      if (binding) return binding.property ? { member: binding.property } : { value: expr.name }
    }
    return { value: expr.name }
  }

  #uncertain(at: Omit<Mention, "expr">, expr: Expr): ExtractedRelation | null {
    const by = this.#handed(expr)
    return by.member === undefined && by.value === undefined ? null : { ...at, ...by }
  }

  #links(): ExtractedLink[] {
    const links: ExtractedLink[] = []
    const seen = new Set<string>()
    const add = (
      owner: number,
      role: ExtractedLink["role"],
      name: string,
      meaning: Meaning
    ): boolean => {
      let to: Pick<ExtractedLink, "target" | "module" | "path">
      let instance = false
      if (meaning.m === "symbol") {
        const target = meaning.binding.node ?? meaning.binding.owner
        if (target === undefined) return false
        // What a function builds is recorded on the function.
        if (target === owner && role !== "returns") return false
        to = { target }
        instance = meaning.instance
      } else if (meaning.m === "import") {
        const { module, path: from, member } = meaning
        to = { module, path: member === null ? from : `${from}.${member}` }
        instance = meaning.instance
      } else return false
      const key = `${owner}\0${role}\0${name}\0${to.target ?? ""}\0${to.module ?? ""}\0${to.path ?? ""}`
      if (seen.has(key)) return true
      seen.add(key)
      links.push({ owner, role, name, ...to, ...(instance ? { instance } : {}) })
      return true
    }

    for (const { name, expr } of this.#exports) {
      const parts = expr.k === "all" ? expr.of : [expr]
      let exported = false
      for (const part of parts) {
        const meaning = this.#evaluate(part, 0)
        if (meaning.m === "symbol" && meaning.binding.node !== undefined)
          this.#nodes[meaning.binding.node]!.is_exported = 1
        exported = add(0, "export", name, meaning) || exported
      }
      // Exported, but nothing with a symbol: the file is as close as it gets.
      if (!exported) links.push({ owner: 0, role: "export", name, target: 0, instance: true })
    }
    for (const at of this.#stars) links.push({ owner: 0, role: "star", name: "", module: at })

    /** What the members of `binding` lead to, recorded on `owner`. */
    const describe = (owner: number, binding: Binding) => {
      for (const [name, member] of binding.members ?? [])
        // A member with a symbol of its own is found below its owner.
        if (member.node === undefined || this.#nodes[member.node]!.parent !== owner)
          add(owner, "member", name, this.#meaning(member, 0))
      for (const base of binding.bases ?? []) add(owner, "base", "", this.#evaluate(base, 0))
    }
    for (const binding of this.#symbols) {
      const owner = binding.node!
      describe(owner, binding)
      const held = binding.type ?? binding.alias
      if (held) add(owner, "is", "", this.#evaluate(held, 0))
      if (binding.returns) add(owner, "returns", "", this.#evaluate(binding.returns, 0))
    }
    for (const binding of this.#objects.values())
      if (binding.owner !== undefined) describe(binding.owner, binding)
    return links
  }
}
