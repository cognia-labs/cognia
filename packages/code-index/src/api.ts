// What the index is asked and what it answers.

import type { RelationKind } from "./model.ts"
import type { ResourceLocations } from "./resources.ts"
import type { MatchKind } from "./search.ts"
import type { Excerpt } from "./source-text.ts"
import type { SearchFilter, SkipReason } from "./store.ts"

export interface OpenIndexOptions {
  /** The directory to index. */
  root: string
  /**
   * The SQLite file the index is kept in; its directory is created. The file is a
   * cache: one that is damaged or was written by another version is replaced.
   * ":memory:" keeps nothing.
   */
  database: string
  /**
   * Files that are never read, named or shown, as `.gitignore` patterns relative to
   * `root`. Nothing in the repository can take them back in. Dot files,
   * `node_modules`, symbolic links and whatever git ignores are left out anyway.
   */
  exclude?: readonly string[]
  /** Hear of changes as they happen. Without it files are compared when asked. */
  watch?: boolean
  /** Where a host that bundles this package put what it opens by path. */
  resources?: ResourceLocations
}

/** A symbol, a Markdown section (`section`) or a whole file (`file`). */
export interface CodeSymbol {
  /** Says the file and the qualified name. It can change when the code does. */
  id: string
  kind: string
  name: string
  qualifiedName: string
  /** Relative to the root, `/`-separated. */
  file: string
  language: string
  startLine: number
  endLine: number
  signature: string | null
  documentation: string | null
  visibility: string | null
  returnType: string | null
  isExported: boolean
  isAsync: boolean
  isStatic: boolean
}

export interface QueryOptions {
  /** The longest this question waits for the index to catch up. */
  waitMs?: number
  /** Ends this question's waiting and reading; work others wait for goes on. */
  signal?: AbortSignal
}

/** What an answer rests on, so that an empty one can be told from a missing one. */
export interface Coverage {
  /** The first build has not finished: what is not found may only not be indexed yet. */
  building: boolean
  /** Files may have changed without anybody saying so, and that has not been checked yet. */
  unchecked: boolean
  /** Files or directories known to have changed that the index does not reflect yet. */
  stale: string[]
  files: {
    indexed: number
    /** Known and not indexed yet. */
    pending: number
    /** Left out: too large, or unreadable. */
    skipped: number
    /** Indexed, with parts the parser could not read. */
    incomplete: number
  }
  /** Why the last update did not (fully) work; what was indexed before still answers. */
  failure: string | null
}

export interface Answer {
  /** Grows with every change to the index; ids of symbols belong to one revision. */
  revision: number
  coverage: Coverage
}

export interface SearchOptions extends QueryOptions, SearchFilter {
  limit?: number
  /** The most characters of source each hit shows. */
  maxChars?: number
}

export interface SearchHit {
  symbol: CodeSymbol
  match: MatchKind
  /** Its source, around what matched. */
  source: Excerpt
  /** The SHA-1 of the file's content: the revision `source` is taken from. */
  contentHash: string
}

/** What a target (an id, a qualified name or a name) means. */
export interface Lookup {
  /** The one symbol it means, or null. */
  symbol: CodeSymbol | null
  /** The symbols it may mean when it is not certain; at most a few of them. */
  candidates: CodeSymbol[]
}

export interface InspectOptions extends QueryOptions {
  maxChars?: number
}

/** Where one symbol relates to another, in the source of the first. */
export interface RelationSite {
  kind: RelationKind
  line: number
  /** From 0, in UTF-16 units. */
  column: number
}

/** A symbol a traversal reached. */
export interface Reached {
  symbol: CodeSymbol
  /** How many relations away. */
  distance: number
  /** The relation that led to it, and the symbol on its other end. */
  by: RelationSite
  through: CodeSymbol
}

/** Something that may be a relation of the start, and why nobody can tell. */
export interface Uncertain {
  /** The symbol whose code it is in. */
  symbol: CodeSymbol
  site: RelationSite
  /** The name as it stands in the code. */
  name: string
  /**
   * `receiver`: the type of what it is called on is not known.
   * `value`: it calls a value it was given.
   * `import`: the import, or the name in it, was not found.
   */
  why: "receiver" | "value" | "import"
  /** Symbols with that name, when looking from the calling side. */
  candidates: CodeSymbol[]
}

export interface Traversal {
  /** Closest first. Only relations the code itself settles. */
  reached: Reached[]
  /** True when `reached` stops at the limit and there is more. */
  incomplete: boolean
  /** Possible relations of the start itself; `total` counts up to a limit. */
  uncertain: { total: number; atLeast: boolean; samples: Uncertain[] }
}

export interface TraverseOptions extends QueryOptions {
  /**
   * `callers`: what uses the symbol. `callees`: what it uses. `impact`: everything a
   * change to it can reach, types, heirs and importers included.
   */
  direction: "callers" | "callees" | "impact"
  /** How many relations away to look. */
  depth?: number
  /** The most symbols to reach. */
  limit?: number
  /** The most uncertain relations to describe. */
  samples?: number
}

export interface FilesOptions extends QueryOptions {
  /** Continue after this path. */
  after?: string
  limit: number
  /** Only files at or below this path. */
  under?: string
  /** Only files the index cannot fully answer for. */
  troubled?: boolean
}

export interface IndexedFile {
  path: string
  language: string
  /** How many symbols and sections it holds; null until it has been indexed. */
  symbols: number | null
  /** Why it was left out; null when it was not. */
  leftOut: SkipReason | null
  /** What could not be read in it, in words. */
  unread: string[]
}

export interface IndexStatus extends Answer {
  root: string
  /** Whether changes are heard of as they happen. */
  watching: boolean
  /** Why the index cannot be used here, when it cannot. */
  unavailable?: string
  /** Why the index is not kept, when `database` is no place to keep it. */
  notKept?: string
  /** Why the index runs in the asking thread, which it can hold up, instead of its own. */
  sharesThread?: string
}

export interface IndexStatistics {
  files: number
  symbols: number
  relations: number
  /** Files by language. */
  languages: Record<string, number>
}

/** An open index. Nothing is read before the first question. */
export interface CodeIndex {
  readonly root: string
  /** Files that were written, moved or removed, by absolute path. The next question waits for them. */
  reportChanges(paths: readonly string[]): void
  search(query: string, options?: SearchOptions): Promise<Answer & { hits: SearchHit[] }>
  /** A symbol with its source (null for a whole file, or when the file has just changed). */
  inspect(
    target: string,
    options?: InspectOptions
  ): Promise<Answer & Lookup & { source: Excerpt | null }>
  traverse(
    target: string,
    options: TraverseOptions
  ): Promise<Answer & Lookup & { traversal: Traversal | null }>
  /** Files in path order; `next` continues where this page ended. */
  files(options: FilesOptions): Promise<Answer & { files: IndexedFile[]; next: string | null }>
  /** How the index stands, without waiting for it. Starts it when nothing has yet. */
  status(): Promise<IndexStatus>
  /** Counts over the whole index, which take longer than `status`. */
  statistics(): Promise<IndexStatistics>
  /** Bring the index up to date, as every question does first. */
  refresh(options?: QueryOptions): Promise<void>
  /** Hear of changes as they happen, from now on. */
  watch(): void
  /** Whether an update or a question is running. */
  isBusy(): boolean
  /** Questions under way fail. Resolves when the index has let go of its files. */
  close(): Promise<void>
}
