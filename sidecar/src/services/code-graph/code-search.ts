// The code domain's search (ADR-0115 §12, D6/D18): one query over a
// repository's code index, symbols and Markdown sections together.
//
// `retrieval_search` reaches it through the `retrieval` module's code member:
// on the desktop as the sidecar feature call `code-graph-search`, in the CLI
// and on the headless Host in-process (the CLI registers it as the code search
// backend). Either way the index is the same `.cognia/codegraph.db` the
// `codegraph_*` tools read, rooted by the same rule (`resolveCodeGraphIndexRoot`):
// the repository root, or the session's directory when a process sandbox does
// not cover the repository.
//
// The index is the process's one for that repository (`index-registry.ts`),
// shared with every session's `codegraph_*` tools. Search holds it between
// searches, so a later one only has to catch up with what changed, and lets go
// after `IDLE_CLOSE_MS` idle; it holds at most `MAX_OPEN_INDEXES`, not counting
// those that are being updated.
//
// Hits come in the index's own order, which knows names, words and their
// weights; whoever mixes them with other sources must keep it. What the answer may be
// missing (a first build under way, files changed a moment ago, files the parser
// could not read) comes as `notes`, so that no hits is not taken for no such code.

import { coverageNotes, gapsNote, type Coverage } from "./coverage.ts"
import { holdIndex, type IndexHold } from "./index-registry.ts"
import type { SearchHit } from "./index-service.ts"
import { resolveCodeGraphIndexRoot, type CodeGraphSandboxScope } from "./lazy-resolver.ts"
import type { MatchKind } from "./search.ts"
import { CodeGraphUnavailableError, type SearchFilter } from "./store.ts"

/** The most hits one search returns. */
export const CODE_SEARCH_MAX_LIMIT = 50
/** The longest snippet a hit carries; `codegraph_node` reads the whole node. */
export const CODE_SNIPPET_MAX_CHARS = 1_200
const DEFAULT_LIMIT = 20
const IDLE_CLOSE_MS = 10 * 60_000
const MAX_OPEN_INDEXES = 4
/** How soon indexes that were over the limit but at work are looked at again. */
const TRIM_AGAIN_MS = 5_000

export interface CodeSearchRequest {
  /** The session's working directory. */
  cwd: string
  /** The session's process sandbox; the index root must stay inside it. */
  sandbox?: CodeGraphSandboxScope | null
  query: string
  limit?: number
  /** Only hits these allow; applied before the best ones are chosen. */
  filter?: SearchFilter
}

export interface CodeSearchHit {
  /** The node id the `codegraph_*` tools take. */
  id: string
  /** A symbol kind (`function`, `class`, …) or `section` for a Markdown heading. */
  kind: string
  name: string
  qualifiedName: string
  /** Root-relative, `/`-separated. */
  file: string
  language: string
  /** The lines of the whole symbol or section. */
  startLine: number
  endLine: number
  signature: string | null
  docstring: string | null
  match: MatchKind
  /** Its source, around what matched; at most {@link CODE_SNIPPET_MAX_CHARS}. */
  snippet: string
  /** Where the snippet is in the indexed revision of the file. */
  snippetStartLine: number
  snippetEndLine: number
  startOffset: number
  endOffset: number
  /** The symbol has more source than the snippet shows. */
  isCut: boolean
  /** The indexed file's content hash: the revision the offsets refer to. */
  contentHash: string
}

export type CodeSearchResult =
  | {
      status: "ok"
      /** The indexed directory. */
      root: string
      /** Best first. */
      hits: CodeSearchHit[]
      /** Changes whenever the index does. */
      generation: string
      coverage: Coverage
      /** What the answer may be missing, one sentence each; none when it covers everything. */
      notes: string[]
    }
  | { status: "unavailable"; reason: string }

interface OpenIndex {
  hold: IndexHold
  timer: ReturnType<typeof setTimeout> | null
  /** Searches running on it. */
  searches: number
}

/** Least recently used first. */
const open = new Map<string, OpenIndex>()

const isBusy = ({ searches, hold }: OpenIndex): boolean => searches > 0 || hold.service.isBusy()

function close(root: string, entry: OpenIndex): void {
  if (open.get(root) !== entry) return
  open.delete(root)
  if (entry.timer) clearTimeout(entry.timer)
  // The index closes when no session holds it either.
  entry.hold.release()
}

function closeWhenIdle(root: string, entry: OpenIndex): void {
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = setTimeout(() => {
    // Idle only counts from when the work is done.
    if (isBusy(entry)) closeWhenIdle(root, entry)
    else close(root, entry)
  }, IDLE_CLOSE_MS)
  // An idle index never keeps the process alive.
  entry.timer.unref?.()
}

let trimming: ReturnType<typeof setTimeout> | null = null

/** Let go of the least recently used indexes over the limit, once they are not at work. */
function trim(): void {
  const newest = [...open.keys()].at(-1)
  for (const [root, entry] of open) {
    if (open.size <= MAX_OPEN_INDEXES) return
    if (root !== newest && !isBusy(entry)) close(root, entry)
  }
  if (open.size <= MAX_OPEN_INDEXES || trimming) return
  trimming = setTimeout(() => {
    trimming = null
    trim()
  }, TRIM_AGAIN_MS)
  trimming.unref?.()
}

function indexFor(root: string): OpenIndex {
  const entry = open.get(root) ?? {
    hold: holdIndex(root, { watch: true }),
    timer: null,
    searches: 0,
  }
  open.delete(root)
  open.set(root, entry)
  closeWhenIdle(root, entry)
  return entry
}

let firstWaitMs: number | undefined

/** Replace how long a search waits for its index (tests only); returns the previous wait. */
export function setCodeSearchIndexWait(ms: number | undefined): number | undefined {
  const previous = firstWaitMs
  firstWaitMs = ms
  return previous
}

/** Let go of every index (process shutdown, tests). */
export function closeCodeSearchIndexes(): void {
  for (const [root, entry] of open) close(root, entry)
}

/** The reason given when building or updating an index fails for any other cause. */
export const INDEX_BUILD_FAILED = "the code index could not be built"
/** The reason given when an index that is there cannot be searched. */
export const INDEX_SEARCH_FAILED = "the code index could not be searched"

const NO_WORDS: Coverage = {
  building: false,
  unchecked: false,
  stale: [],
  files: { indexed: 0, pending: 0, skipped: 0, incomplete: 0 },
  failure: null,
}

function hitOf({ node, match, hash, source }: SearchHit): CodeSearchHit {
  return {
    id: node.id,
    kind: node.kind,
    name: node.name,
    qualifiedName: node.qualified_name,
    file: node.file_path,
    language: node.language,
    startLine: node.start_line,
    endLine: node.end_line,
    signature: node.signature,
    docstring: node.docstring,
    match,
    snippet: source.text,
    snippetStartLine: source.startLine,
    snippetEndLine: source.endLine,
    startOffset: source.startOffset,
    endOffset: source.endOffset,
    isCut: source.isCut,
    contentHash: hash,
  }
}

/**
 * Search the code index for `cwd`'s repository. A failure is an `unavailable`
 * result; only an abort throws. It ends this search's waiting and reading, and
 * leaves an update that others may be waiting for running.
 */
export async function searchCode(
  request: CodeSearchRequest,
  signal?: AbortSignal
): Promise<CodeSearchResult> {
  signal?.throwIfAborted()
  const query = typeof request.query === "string" ? request.query.trim() : ""
  if (!request.cwd) return { status: "unavailable", reason: "the session has no working directory" }
  let root: string
  try {
    root = resolveCodeGraphIndexRoot(request.cwd, request.sandbox ?? null)
  } catch (error) {
    return {
      status: "unavailable",
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  if (!query) return { status: "ok", root, hits: [], generation: "", coverage: NO_WORDS, notes: [] }
  const limit = Math.min(
    CODE_SEARCH_MAX_LIMIT,
    Math.max(1, Math.floor(Number.isFinite(request.limit) ? request.limit! : DEFAULT_LIMIT))
  )

  const entry = indexFor(root)
  const { service } = entry.hold
  const options = { ...(signal ? { signal } : {}) }
  entry.searches += 1
  // What the reader learns is what to do about it; anything else is an internal
  // fault, whose text stays here.
  let otherwise = INDEX_BUILD_FAILED
  try {
    await service.refresh({
      ...options,
      ...(firstWaitMs !== undefined ? { waitMs: firstWaitMs } : {}),
    })
    otherwise = INDEX_SEARCH_FAILED
    const { hits, revision, coverage } = await service.search(query, {
      ...request.filter,
      ...options,
      // It has waited; only what the search itself finds out of date is worth more.
      waitMs: firstWaitMs ?? 1_000,
      limit,
      maxChars: CODE_SNIPPET_MAX_CHARS,
    })
    // Whether something is missing only matters when there was room for more.
    const gaps = hits.length < limit ? gapsNote(coverage) : null
    return {
      status: "ok",
      root,
      hits: hits.map(hitOf),
      generation: `${root}@${revision}`,
      coverage,
      notes: [...coverageNotes(coverage), ...(gaps ? [gaps] : [])],
    }
  } catch (error) {
    if (signal?.aborted) throw error
    // Opened again by the next search.
    if (otherwise === INDEX_BUILD_FAILED) close(root, entry)
    return {
      status: "unavailable",
      reason: error instanceof CodeGraphUnavailableError ? error.message : otherwise,
    }
  } finally {
    entry.searches -= 1
    trim()
  }
}
