// Language registry for the code-graph subsystem.
//
// Maps file extensions to a language id and a grammar, and holds the shared
// descriptor type of the languages read by `../extract-generic.ts`. The extension →
// language idea mirrors `serversForFile` in `src/services/lsp/servers.ts` (we reuse
// the *idea*, not the LSP server list — code-graph supports a fixed set of
// grammars, not arbitrary user-configured servers).
//
// A grammar is loaded lazily by `../parser.ts` only for languages that
// actually appear in the indexed tree; `grammarAssets()` names the `.wasm`
// files shipped under `../grammars/`.

import path from "node:path"

import * as rust from "./rust.ts"
import * as python from "./python.ts"

export type LanguageId = "typescript" | "javascript" | "rust" | "python"

/**
 * What a file is indexed as: a source language with a grammar, or Markdown,
 * which is split by heading instead of parsed by tree-sitter (`../markdown.ts`).
 */
export type IndexedLanguage = LanguageId | "markdown"

/** Markdown extensions (lower-case, with leading dot); MDX's prose indexes the same way. */
export const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set([".md", ".markdown", ".mdx"])

export interface TreePoint {
  row: number
  column: number
}

/**
 * The tree-sitter node surface the descriptors and the extractor read: a
 * web-tree-sitter `Node`, or a test fake that implements only what it needs.
 */
export interface TreeNode {
  /** Unique within its tree; two reads of one node give two objects with one id. */
  id?: number
  type: string
  text: string
  startIndex: number
  endIndex: number
  startPosition: TreePoint
  endPosition: TreePoint
  parent: TreeNode | null
  /** Whether the parser had to recover from an error inside. */
  hasError?: boolean
  previousNamedSibling?: TreeNode | null
  children?: readonly TreeNode[]
  namedChildren: readonly TreeNode[]
  childForFieldName?(name: string): TreeNode | null
}

/** Modifiers and signature bits a descriptor reads off a symbol node. */
export interface SymbolModifiers {
  isExported?: boolean
  isAsync?: boolean
  isStatic?: boolean
  isAbstract?: boolean
  visibility?: string | null
  returnType?: string | null
  signature?: string | null
}

/** One name an import statement brings into the file. */
export interface ImportedName {
  /** The module as written: `.util`, `a.b`, `crate::foo`. */
  module: string
  /** The name within the module; null for the module itself. */
  name: string | null
  /** What the file calls it. */
  alias: string
}

/** What a call names, and what it is called on. */
export interface Callee {
  name: string
  /** Undefined for a bare name; null when the receiver is not a plain name. */
  on?: string | null
}

/**
 * How a language without a binding pass of its own is read (Python, Rust).
 * Their calls are linked only where the file's own scopes or an import settle
 * them, so their coverage is partial. TypeScript has `extract-typescript.ts`.
 */
export interface LanguageDescriptor {
  /** AST node type → graph symbol kind. */
  SYMBOL_TYPES: Readonly<Record<string, string>>
  CALL_TYPES: ReadonlySet<string>
  IMPORT_TYPES: ReadonlySet<string>
  /** Nodes that bring names of their own: functions and closures. */
  FUNCTION_TYPES: ReadonlySet<string>
  nodeName(node: TreeNode): string | null
  refineKind?(node: TreeNode, baseKind: string): string
  shouldSkip?(node: TreeNode): boolean
  callee(callNode: TreeNode): Callee | null
  importedNames(node: TreeNode): ImportedName[]
  /** The names a function's parameters and assignments bind, nested functions excluded. */
  localNames(functionNode: TreeNode): Set<string>
  baseNames?(node: TreeNode): string[]
  modifiers(node: TreeNode, source: string): SymbolModifiers
  /** Rust `impl Trait for Type` pairs (type → trait). */
  implEdges?(root: TreeNode): { from: string; to: string }[]
}

const DESCRIPTORS: Readonly<Partial<Record<LanguageId, LanguageDescriptor>>> = { rust, python }

export const SUPPORTED_LANGUAGES: readonly LanguageId[] = Object.freeze([
  "typescript",
  "javascript",
  "rust",
  "python",
])

/**
 * Languages whose relations are only partly followed: a missing relation in
 * them is no evidence that there is none.
 */
export const PARTIAL_LANGUAGES: ReadonlySet<string> = new Set(["rust", "python"])

/**
 * Extension (lower-case, with leading dot) → language id. TSX/JSX share the
 * typescript/javascript extraction, but use a distinct tree-sitter *grammar*: see
 * `EXT_TO_GRAMMAR`. `.mjs`/`.cjs` are JavaScript; `.mts`/`.cts` are TypeScript.
 */
export const EXT_TO_LANGUAGE: Readonly<Record<string, LanguageId>> = Object.freeze({
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".rs": "rust",
  ".py": "python",
  ".pyi": "python",
})

/**
 * Extension → tree-sitter grammar key. The grammar key names the `.wasm` file
 * (`tree-sitter-<key>.wasm`). `tsx` and `typescript` are genuinely distinct
 * tree-sitter grammars (the `tsx` grammar parses JSX; the `typescript` grammar
 * parses `<T>` type-assertion syntax that conflicts with JSX), so `.tsx`/`.jsx`
 * route to `tsx` while `.ts`/`.mts`/`.cts` route to `typescript`. JavaScript
 * (`.js`/`.mjs`/`.cjs`) uses the `tsx` grammar too — it is a superset that
 * parses plain JS and JSX, sparing a separate javascript grammar.
 */
export const EXT_TO_GRAMMAR: Readonly<Record<string, string>> = Object.freeze({
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "tsx",
  ".jsx": "tsx",
  ".mjs": "tsx",
  ".cjs": "tsx",
  ".rs": "rust",
  ".py": "python",
  ".pyi": "python",
})

/**
 * Resolve a file path to what it is indexed as, or `null` when the extension
 * is not one we extract.
 */
export function languageFor(filePath: unknown): IndexedLanguage | null {
  if (typeof filePath !== "string" || filePath.length === 0) return null
  const ext = path.extname(filePath).toLowerCase()
  if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown"
  return EXT_TO_LANGUAGE[ext] ?? null
}

/** True when the path is a source or Markdown file we know how to extract. */
export function isSupportedFile(filePath: unknown): boolean {
  return languageFor(filePath) !== null
}

/**
 * Resolve a file path to its tree-sitter grammar key (the `.wasm` basename
 * without the `tree-sitter-` prefix), or `null` when unsupported.
 */
export function grammarKeyFor(filePath: unknown): string | null {
  if (typeof filePath !== "string" || filePath.length === 0) return null
  const ext = path.extname(filePath).toLowerCase()
  return EXT_TO_GRAMMAR[ext] ?? null
}

/** The distinct grammar keys we may load. */
export const GRAMMAR_KEYS: readonly string[] = Object.freeze([
  ...new Set(Object.values(EXT_TO_GRAMMAR)),
])

/** The descriptor of a language read by `extract-generic.ts`, or null. */
export function descriptorFor(language: string): LanguageDescriptor | null {
  return (DESCRIPTORS as Readonly<Record<string, LanguageDescriptor | undefined>>)[language] ?? null
}

/**
 * The set of distinct grammar `.wasm` filenames we may load — one per grammar
 * key. Used by the build copy-step (`copy-codegraph-grammars.mjs`) and the
 * parser's grammar locator.
 */
export function grammarAssets(): string[] {
  return GRAMMAR_KEYS.map((key) => `tree-sitter-${key}.wasm`)
}
