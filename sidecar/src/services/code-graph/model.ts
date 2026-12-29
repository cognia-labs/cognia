// What one file contributes to the index.
//
// A file's contribution is self-contained: its symbols, the modules it asks
// for, how its symbols relate to others, and what it offers to other files.
// Nothing in it depends on another file. A relation the file settles alone names
// its target; one that leaves the file says where to look (`module`, `path`,
// `member`), and `graph.ts` looks there when it is asked. So indexing a file
// never touches another file's rows, and an index built in any order, or
// updated one file at a time, answers the same.

/**
 * How one symbol relates to another. Kept apart so that "who calls this" is not
 * answered with "who mentions its type".
 */
export type RelationKind =
  /** `f()`, `new F()`, `` f`…` ``. */
  | "calls"
  /** `<F />`. */
  | "renders"
  /** `F` as a value: passed, stored, read. */
  | "references"
  /** `F` in a type. */
  | "types"
  | "extends"
  | "implements"
  /** An import specifier, from the importing file. */
  | "imports"
  /** A re-export, from the re-exporting file. */
  | "exports"

/** A symbol, a Markdown section, or (always first in its file) the file itself. */
export interface ExtractedNode {
  /**
   * `<file>::<qualified name>`, or just the path for a file. A later definition
   * of the same qualified name gets `#2`, `#3`, … in source order. It names the
   * same symbol after an edit elsewhere in the file, but it is only certain
   * within one revision of the index.
   */
  id: string
  kind: string
  name: string
  qualified_name: string
  /** Position of the enclosing node in the file's `nodes`; null for the file. */
  parent: number | null
  start_line: number
  start_col: number
  end_line: number
  end_col: number
  docstring: string | null
  signature: string | null
  visibility: string | null
  is_exported: number
  is_async: number
  is_static: number
  return_type: string | null
  /** The prose a Markdown section holds, for the full-text index; it is not stored. */
  text?: string
  /** A later part of the section that is its parent. */
  is_part?: boolean
}

/**
 * Where something defined elsewhere is found: `path` within the module at
 * `module` (a position in the file's `modules`). A path is an export name
 * followed by the steps taken from it: `.name` for a member and `()` for the
 * result of a call, so `createStore().get` is the `get` of what `createStore`
 * returns. `*` is the module itself.
 */
export interface ModulePath {
  module: number
  path: string
}

/**
 * One relation from the symbol at `source`. Exactly one of these holds:
 *   - `target`: the symbol is in this file;
 *   - `module` and `path`, with `member` when the last step is one: in another;
 *   - `member` alone: the member of a receiver whose type is not known, or a
 *     name nothing in the file declares. Symbols with that name may be meant.
 *   - `value`: the local name of a value the code was handed. What it holds is
 *     not known, and its name says nothing about it. `module` is kept when the
 *     value came from one, since a value from outside the repository is no gap.
 */
export interface ExtractedRelation {
  source: number
  kind: RelationKind
  line: number
  col: number
  target?: number
  module?: number
  path?: string
  member?: string
  value?: string
}

export type LinkRole =
  /** `owner` is the file: it exports `name`. */
  | "export"
  /** `owner` is the file: it exports everything the module does (`export *`). */
  | "star"
  /** The property `name` of `owner` holds, or is typed as, something. */
  | "member"
  /** `owner` inherits from something. */
  | "base"
  /** Calling `owner` gives something. */
  | "returns"
  /** `owner` is itself another name for something, or typed as it. */
  | "is"

/** What a symbol leads to, for paths that pass through this file. */
export interface ExtractedLink {
  owner: number
  role: LinkRole
  /** The export or property name; empty for the other roles. */
  name: string
  target?: number
  module?: number
  path?: string
  /** True when `owner` holds a value of that type rather than the thing itself. */
  instance?: boolean
}

export interface ExtractedFile {
  /** Null for a file no extractor claims. */
  language: string | null
  /** The file first, then its symbols in source order. */
  nodes: ExtractedNode[]
  /** The module specifiers the file names, each once. */
  modules: string[]
  relations: ExtractedRelation[]
  links: ExtractedLink[]
  /**
   * What could not be read: the parser recovered from syntax it does not know,
   * so the symbols around it may be missing.
   */
  errors: string[]
}

/** Hands out a file's node ids. */
export class NodeIds {
  readonly #filePath: string
  readonly #taken = new Map<string, number>()

  constructor(filePath: string) {
    this.#filePath = filePath
  }

  next(qualifiedName: string): string {
    const seen = (this.#taken.get(qualifiedName) ?? 0) + 1
    this.#taken.set(qualifiedName, seen)
    const id = `${this.#filePath}::${qualifiedName}`
    return seen === 1 ? id : `${id}#${seen}`
  }
}

/** The node of the file itself. */
export function fileNode(filePath: string, name: string, lines: number): ExtractedNode {
  return {
    id: filePath,
    kind: "file",
    name,
    qualified_name: filePath,
    parent: null,
    start_line: 1,
    start_col: 0,
    end_line: lines,
    end_col: 0,
    docstring: null,
    signature: null,
    visibility: null,
    is_exported: 0,
    is_async: 0,
    is_static: 0,
    return_type: null,
  }
}

/** How many lines `source` has. */
export function lineCount(source: string): number {
  let count = 1
  for (let at = source.indexOf("\n"); at !== -1; at = source.indexOf("\n", at + 1)) count += 1
  return count
}
