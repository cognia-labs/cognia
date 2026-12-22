// The code domain's search (ADR-0115 §12, D6/D18): one full-text query over a
// repository's Code Graph index, symbols and Markdown sections together.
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
// searches, so a later search only re-indexes what changed (the watcher's
// pending set), and lets go after `IDLE_CLOSE_MS` idle; it holds at most
// `MAX_OPEN_INDEXES`. Neither lets go of an index while it is building.
//
// A first build takes minutes on a large repository (this one: about
// seven), longer than a tool call may wait. A search waits for the
// index up to `INDEX_WAIT_MS`, then answers that it is still building and
// leaves the build running, so the agent can go on with its other sources
// and search code again later.
//
// A hit carries what the retrieval kernel needs: the text the index matched
// (for the kernel's own keyword scoring across domains), a snippet of the
// node's lines, and a citation pinned to the file's content hash. A hit whose
// file changed since it was indexed is dropped and the file re-indexed on the
// next search, so a snippet never mixes two versions of a file.

import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { holdIndex, type IndexHold } from "./index-registry.ts"
import { INDEX_WAIT_MS, stillBuildingReason, type IndexService } from "./index-service.ts"
import { sectionIdOf } from "./markdown.ts"
import { CodeGraphUnavailableError, type SearchHit } from "./store.ts"
import { resolveCodeGraphIndexRoot, type CodeGraphSandboxScope } from "./lazy-resolver.ts"

/** The most hits one search returns. */
export const CODE_SEARCH_MAX_LIMIT = 50
/** The longest snippet a hit carries; `codegraph_node` reads the whole node. */
export const CODE_SNIPPET_MAX_CHARS = 1_500
const IDLE_CLOSE_MS = 10 * 60_000
const MAX_OPEN_INDEXES = 4
const MAX_FILE_BYTES = 5 * 1024 * 1024

export interface CodeSearchRequest {
  /** The session's working directory. */
  cwd: string
  /** The session's process sandbox; the index root must stay inside it. */
  sandbox?: CodeGraphSandboxScope | null
  query: string
  limit?: number
}

export interface CodeSearchHit {
  /** The node id `codegraph_node` / `callers` / `impact` take. */
  id: string
  /** A symbol kind (`function`, `class`, …) or `section` for a Markdown heading. */
  kind: string
  name: string
  qualifiedName: string
  /** Root-relative, `/`-separated. */
  file: string
  language: string | null
  startLine: number
  endLine: number
  signature: string | null
  docstring: string | null
  /** The node's first lines, capped at {@link CODE_SNIPPET_MAX_CHARS}. */
  snippet: string
  /** Full-text rank, higher is better. */
  score: number
  /** The indexed file's content hash: the revision the citation refers to. */
  contentHash: string
  /** Character offsets of the node's lines in that revision. */
  startOffset: number
  endOffset: number
}

export type CodeSearchResult =
  | {
      status: "ok"
      /** The indexed directory. */
      root: string
      hits: CodeSearchHit[]
      /** Changes whenever the hits or their files do. */
      generation: string
      /** Files changed on disk and not yet re-indexed. */
      pending: number
    }
  | { status: "unavailable"; reason: string }

interface OpenIndex {
  hold: IndexHold
  service: IndexService
  timer: ReturnType<typeof setTimeout> | null
  /** The build or re-index in flight, which neither idling nor eviction interrupts. */
  busy: Promise<unknown> | null
}

const open = new Map<string, OpenIndex>()

function close(root: string): void {
  const entry = open.get(root)
  if (!entry) return
  open.delete(root)
  if (entry.timer) clearTimeout(entry.timer)
  // The index closes when no session holds it either.
  entry.hold.release()
}

function armIdleClose(root: string, entry: OpenIndex): void {
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = setTimeout(() => {
    if (open.get(root) !== entry) return
    // Still building: idle only counts from when the build is done.
    if (entry.busy) armIdleClose(root, entry)
    else close(root)
  }, IDLE_CLOSE_MS)
  // An idle index never keeps the process alive.
  entry.timer.unref?.()
}

function touch(root: string, entry: OpenIndex): void {
  armIdleClose(root, entry)
  // Most recently used last.
  open.delete(root)
  open.set(root, entry)
}

let indexWaitMs = INDEX_WAIT_MS

/** Replace how long a search waits for its index (tests only); returns the previous wait. */
export function setCodeSearchIndexWait(ms: number): number {
  const previous = indexWaitMs
  indexWaitMs = ms
  return previous
}

function indexFor(root: string): OpenIndex {
  let entry = open.get(root)
  if (!entry) {
    const hold = holdIndex(root, { watch: true })
    entry = { hold, service: hold.service, timer: null, busy: null }
    open.set(root, entry)
    // Least recently used first; a building index stays open over the limit.
    for (const [other, candidate] of open) {
      if (open.size <= MAX_OPEN_INDEXES) break
      if (other !== root && !candidate.busy) close(other)
    }
  }
  touch(root, entry)
  return entry
}

/**
 * Bring the index up to date, waiting at most `indexWaitMs`: true once it is,
 * false while it is still building. A build that outlives the wait carries on,
 * and if it fails, the index is closed so the next search opens it again.
 */
async function syncWithin(root: string, entry: OpenIndex): Promise<boolean> {
  const sync = entry.busy ?? entry.service.syncStale()
  if (entry.busy !== sync) {
    entry.busy = sync
    sync.then(
      () => {
        if (entry.busy === sync) entry.busy = null
      },
      () => {
        if (entry.busy === sync) entry.busy = null
        if (open.get(root) === entry) close(root)
      }
    )
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), indexWaitMs)
  })
  try {
    return await Promise.race([sync.then(() => true as const), waited])
  } finally {
    clearTimeout(timer)
  }
}

/** The answer while an index is still building: how far it is, and what to do meanwhile. */
function buildingReason(service: IndexService): string {
  let files = 0
  try {
    files = service.progress().files
  } catch {
    /* the count is only a progress hint */
  }
  return stillBuildingReason(files)
}

/** Close every open index (process shutdown, tests). */
export function closeCodeSearchIndexes(): void {
  for (const root of [...open.keys()]) close(root)
}

/** The reason given when building or refreshing an index fails for any other cause. */
export const INDEX_BUILD_FAILED = "the code index could not be built"

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface FileLines {
  hash: string
  lines: string[]
  /** Character offset where each line starts. */
  starts: number[]
}

/** A file's lines, when the bytes on disk are the indexed revision. */
function readIndexedLines(root: string, rel: string, indexedHash: string): FileLines | null {
  try {
    const abs = path.join(root, ...rel.split("/"))
    if (fs.statSync(abs).size > MAX_FILE_BYTES) return null
    const bytes = fs.readFileSync(abs)
    const hash = crypto.createHash("sha1").update(bytes).digest("hex")
    if (hash !== indexedHash) return null
    const text = bytes.toString("utf-8")
    const lines: string[] = []
    const starts: number[] = []
    const breaks = /\r?\n/g
    let from = 0
    for (let match = breaks.exec(text); match; match = breaks.exec(text)) {
      starts.push(from)
      lines.push(text.slice(from, match.index))
      from = match.index + match[0].length
    }
    starts.push(from)
    lines.push(text.slice(from))
    return { hash, lines, starts }
  } catch {
    // Replaced or removed between the index and the read.
    return null
  }
}

function capSnippet(text: string): string {
  return text.length <= CODE_SNIPPET_MAX_CHARS
    ? text
    : `${text.slice(0, CODE_SNIPPET_MAX_CHARS)}\n…`
}

/**
 * The best `limit` hits with a long Markdown section counted once, as its
 * best-ranked part: every part carries the heading, so a query that matches it
 * would otherwise fill the answer with one section.
 */
function searchSections(service: IndexService, query: string, limit: number): SearchHit[] {
  for (let fetch = limit; ; fetch *= 4) {
    const ranked = service.search(query, { limit: fetch })
    const best = new Map<string, SearchHit>()
    for (const hit of ranked) {
      const key = sectionIdOf(hit.node.id)
      if (!best.has(key)) best.set(key, hit)
    }
    if (best.size >= limit || ranked.length < fetch) return [...best.values()].slice(0, limit)
  }
}

/** Search the code index for `cwd`'s repository. Never throws: a failure is `unavailable`. */
export async function searchCode(request: CodeSearchRequest): Promise<CodeSearchResult> {
  const query = typeof request.query === "string" ? request.query.trim() : ""
  if (!request.cwd) return { status: "unavailable", reason: "the session has no working directory" }
  let root: string
  try {
    root = resolveCodeGraphIndexRoot(request.cwd, request.sandbox ?? null)
  } catch (error) {
    return { status: "unavailable", reason: message(error) }
  }
  const limit = Math.min(
    CODE_SEARCH_MAX_LIMIT,
    Math.max(1, Math.floor(Number.isFinite(request.limit) ? request.limit! : 20))
  )
  let service: IndexService
  try {
    const entry = indexFor(root)
    service = entry.service
    // Builds the index on the first search; later ones re-index what changed.
    if (!(await syncWithin(root, entry))) {
      return { status: "unavailable", reason: buildingReason(service) }
    }
  } catch (error) {
    close(root)
    // The reason reaches the model: Code Graph's own unavailable reason says
    // what to fix, anything else is an internal fault whose text stays here.
    return {
      status: "unavailable",
      reason: error instanceof CodeGraphUnavailableError ? error.message : INDEX_BUILD_FAILED,
    }
  }
  // Not `status()`: its counts read the whole graph on every search.
  const progress = service.progress()
  if (progress.unavailable) return { status: "unavailable", reason: progress.unavailable }
  if (!query) {
    return { status: "ok", root, hits: [], generation: "", pending: progress.pending }
  }

  const files = new Map<string, FileLines | null>()
  const hits: CodeSearchHit[] = []
  for (const { node, score } of searchSections(service, query, limit)) {
    const record = service.getFile(node.file_path)
    if (!record) continue
    if (!files.has(node.file_path))
      files.set(node.file_path, readIndexedLines(root, node.file_path, record.content_hash))
    const file = files.get(node.file_path)
    if (!file) continue
    const first = Math.max(1, Math.min(node.start_line, file.lines.length))
    const last = Math.max(first, Math.min(node.end_line || first, file.lines.length))
    const body = file.lines.slice(first - 1, last).join("\n")
    hits.push({
      id: node.id,
      kind: node.kind,
      name: node.name,
      qualifiedName: node.qualified_name,
      file: node.file_path,
      language: node.language,
      startLine: first,
      endLine: last,
      signature: node.signature,
      docstring: node.docstring,
      snippet: capSnippet(body),
      score,
      contentHash: file.hash,
      startOffset: file.starts[first - 1]!,
      endOffset: file.starts[last - 1]! + file.lines[last - 1]!.length,
    })
  }
  const generation = crypto
    .createHash("sha1")
    .update(root)
    .update("\0")
    .update(query)
    .update("\0")
    .update(hits.map((hit) => `${hit.id}@${hit.contentHash}`).join("\n"))
    .digest("hex")
  return { status: "ok", root, hits, generation, pending: progress.pending }
}
