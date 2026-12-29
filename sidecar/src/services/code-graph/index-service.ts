// A repository's code index, as one process sees it.
//
// Nothing is read until the first question. The index file outlives the process,
// so a later start only compares the files with it.
//
// Every question first brings the index up to date with the changes heard of so
// far, from the watcher or from whoever made them (`reportChanges`), and waits for
// that briefly. What did not make it in time is named in the answer's coverage.
// With no change heard of, a question reads neither files nor directories.
// Changes nobody hears of are found by comparing all files: at the start, when the
// watcher loses track, every now and then in the background, and, where nothing
// can be watched, whenever the last comparison is too long ago.
//
// Everything here is synchronous where SQLite is: a commit, or a question whose
// pages are not in memory, holds its thread up for as long as the disk takes. An
// agent host therefore runs it in a thread of its own (`index-worker.ts`).

import fs from "node:fs"
import path from "node:path"

import { canonicalisePartial } from "../../platform/fs/paths.ts"
import type { Coverage } from "./coverage.ts"
import { createGraph, type Graph, type Traversal, type TraversalOptions } from "./graph.ts"
import { createIndexWriter, MAX_FILE_BYTES } from "./index-writer.ts"
import type { ExtractionEvent, IndexWriter } from "./index-writer.ts"
import { candidates, type MatchKind } from "./search.ts"
import { queryWords } from "./search-text.ts"
import { createSourceFiles, type SourceFiles } from "./source-files.ts"
import { createSourceTexts, excerptOf, type Excerpt, type SourceTexts } from "./source-text.ts"
import { IndexLayoutNotReadyError } from "./store-sqlite.ts"
import { CodeGraphUnavailableError, createStore } from "./store.ts"
import type {
  FileRecord,
  GraphNode,
  IndexReader,
  IndexStore,
  SearchFilter,
  StoreStats,
} from "./store.ts"
import { startWatcher, type Watcher, type WatcherOptions } from "./watcher.ts"

/** How long a question waits for changes it knows of. */
export const CHANGE_WAIT_MS = 1_000
/** How long the first question waits for the index to be compared with the files, or built. */
export const FIRST_WAIT_MS = 20_000
/** How long a comparison holds where nothing can be watched, at the least. */
const UNWATCHED_CHECK_MS = 1_500
/** And how many times as long as it took: comparing must not become the main work. */
const UNWATCHED_CHECK_SHARE = 10
/** How often everything is compared again although the watcher reports changes. */
const WATCHED_CHECK_MS = 10 * 60_000
/** How long after an environment failure the files it kept out are tried again. */
const RETRY_MS = 30_000
/** How long after the last event the changes are indexed without anybody asking. */
const QUIET_MS = 2_000
/** Past this many changed paths, comparing everything is less work. */
const MANY_PATHS = 2_000
/** First builds one process runs at a time; the others wait their turn. */
const MAX_BUILDS = 2

/** Hits a search returns unless told otherwise. */
const DEFAULT_LIMIT = 20
/** Characters of source a hit or an inspected symbol shows unless told otherwise. */
const DEFAULT_CHARS = 1_500
/** Symbols listed when a name means more than one. */
const MAX_CANDIDATES = 10

export interface IndexServiceOptions {
  root: string
  /** The SQLite index file; omitted: `<root>/.cognia/codegraph.db`. ":memory:" keeps it in memory. */
  dbPath?: string
  watch?: boolean
  now?: () => number
  /** Experimental: two process-wide extraction threads; omitted defaults to serial. */
  extractionWorkers?: 0 | 2
  /** Bounded, content-free diagnostics for controlled extraction experiments. */
  onExtraction?: (event: ExtractionEvent) => void
  /** Whether an update is running, whenever that changes. */
  onBusy?: (isBusy: boolean) => void
  /** Hears of changes; tests stand in for the file system's own. */
  startWatcher?: (root: string, options: WatcherOptions) => Watcher | null
}

export interface QueryOptions {
  /** The longest this question waits for the index to catch up. */
  waitMs?: number
  /** Ends this question's waiting and reading; work others wait for goes on. */
  signal?: AbortSignal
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
  node: GraphNode
  match: MatchKind
  /** The file's content hash: the revision `source` is taken from. */
  hash: string
  /** The symbol's source, around what matched. */
  source: Excerpt
}

/** What a target (an id, a qualified name or a name) means. */
export interface Lookup {
  /** The one symbol it means, or null. */
  node: GraphNode | null
  /** The symbols it may mean when it is not certain; at most a few of them. */
  candidates: GraphNode[]
}

export interface InspectOptions extends QueryOptions {
  maxChars?: number
}

export interface TraverseOptions extends QueryOptions, TraversalOptions {
  direction: "callers" | "callees" | "impact"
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

export interface IndexStatus extends Answer {
  root: string
  /** Whether changes are heard of as they happen. */
  watching: boolean
  /** Why the index cannot be used here, when it cannot. */
  unavailable?: string
  /** Why the index runs in the asking thread, which it can hold up, instead of its own. */
  sharesThread?: string
}

/** The questions the code index answers. */
export interface CodeIndex {
  /** Files that were written, moved or removed, by absolute path. */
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
  files(options: FilesOptions): Promise<Answer & { files: FileRecord[]; next: string | null }>
  /** How the index stands, without waiting for it. Starts it when nothing has yet. */
  status(): Promise<IndexStatus>
  /** Counts over the whole index, which take longer than `status`. */
  statistics(): Promise<StoreStats>
}

export interface IndexService extends CodeIndex {
  root: string
  /** Bring the index up to date, as every question does first. */
  refresh(options?: QueryOptions): Promise<void>
  /** Whether an update is running. */
  isBusy(): boolean
  /** Hear of changes as they happen, for a holder that wants it. */
  watch(): void
  dispose(): void
}

// ---- first builds take turns ----

let builds = 0
const waitingBuilds: (() => void)[] = []

async function inBuildTurn<T>(build: () => Promise<T>): Promise<T> {
  if (builds >= MAX_BUILDS) await new Promise<void>((resolve) => waitingBuilds.push(resolve))
  else builds += 1
  try {
    return await build()
  } finally {
    // The turn passes on directly, so nobody can slip in between.
    const next = waitingBuilds.shift()
    if (next) next()
    else builds -= 1
  }
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export function createIndexService(opts: IndexServiceOptions): IndexService {
  const root = path.resolve(opts.root)
  const now = opts.now ?? Date.now
  const dbPath = opts.dbPath ?? path.join(root, ".cognia", "codegraph.db")

  let disposed = false
  /** Set once opening the store has failed for good: trying again would delete it again. */
  let unavailable: CodeGraphUnavailableError | null = null

  function assertActive(): void {
    if (disposed) throw new Error("code index is closed")
  }

  // ---- the writer ----

  let writer: IndexWriter | null = null
  /** Where the index lives, once decided: the file, or ":memory:" when it cannot be kept safely. */
  let cachePath: string | null = null

  /** The index file, or ":memory:" when the cache path is not safe to write. */
  function resolveCachePath(): string {
    if (cachePath) return cachePath
    let target = dbPath
    if (target !== ":memory:") {
      try {
        const expected = path.join(fs.realpathSync(root), path.relative(root, target))
        for (const suffix of ["", "-wal", "-shm"]) {
          const candidate = target + suffix
          if (
            canonicalisePartial(candidate) !== expected + suffix ||
            fs.lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()
          ) {
            throw new Error("the code index must not be reached through symbolic links")
          }
        }
        fs.mkdirSync(path.dirname(target), { recursive: true })
      } catch {
        // No safe place to persist: the index lives in memory for this run.
        target = ":memory:"
      }
    }
    cachePath = target
    return target
  }

  function startedWriter(): IndexWriter {
    if (writer) return writer
    const target = resolveCachePath()
    // One store for both sides: nothing else could see an in-memory index.
    if (target === ":memory:") memory ??= createStore({ dbPath: target })
    writer = createIndexWriter({
      root,
      dbPath: target,
      now,
      ...(memory ? { store: memory } : {}),
      ...(opts.extractionWorkers !== undefined
        ? { extractionWorkers: opts.extractionWorkers }
        : {}),
      ...(opts.onExtraction ? { onExtraction: opts.onExtraction } : {}),
    })
    return writer
  }

  // ---- the reading side ----

  /** An in-memory index: the writer's own store. */
  let memory: IndexStore | null = null
  let reader: { store: IndexStore; ino: number } | null = null
  let graph: { store: IndexReader; graph: Graph } | null = null

  function closeReader(): void {
    try {
      reader?.store.close()
    } catch {
      /* the old file is gone */
    }
    reader = null
  }

  /**
   * The connection to read, opened once a writer has laid the file out (this
   * process's or another's). Null until then. Opened again when another file took
   * its place (a new layout, a rebuild after damage).
   */
  function readStore(): IndexReader | null {
    if (disposed || unavailable) return null
    const target = resolveCachePath()
    if (target === ":memory:") return memory
    let ino: number | null
    try {
      ino = fs.statSync(target).ino
    } catch {
      ino = null
    }
    if (reader && reader.ino === ino) return reader.store
    closeReader()
    if (ino === null) return null
    try {
      reader = { store: createStore({ dbPath: target, reader: true }), ino }
      return reader.store
    } catch (error) {
      if (error instanceof CodeGraphUnavailableError) unavailable = error
      // Not laid out yet, or held by the writer that is doing it: the next
      // question tries again. Anything else the writer runs into as well.
      if (!(error instanceof IndexLayoutNotReadyError)) failure ??= messageOf(error)
      return null
    }
  }

  function graphOf(store: IndexReader): Graph {
    if (graph?.store !== store) graph = { store, graph: createGraph(store) }
    return graph.graph
  }

  // ---- changes heard of ----

  /** Changed paths the index does not reflect yet. */
  const pending = new Set<string>()
  /** Those the running update looks at. */
  let inFlight: readonly string[] = []
  /** Something may have changed that nobody can name. */
  let inDoubt = true
  let isChecking = false
  /** Changes heard of so far, and how many of them the index reflects. */
  let heard = 1
  let reflected = 0
  let failure: string | null = null
  let failedAt = 0
  /** When everything was last compared, if it was, and how long that took. */
  let checkedAt: number | null = null
  let checkTook = 0

  let canonicalRoot = ""
  let sourceFiles: SourceFiles
  let texts: SourceTexts

  function prepareRoot(): void {
    if (canonicalRoot) return
    canonicalRoot = fs.realpathSync(root)
    sourceFiles = createSourceFiles(canonicalRoot)
    texts = createSourceTexts(canonicalRoot, MAX_FILE_BYTES)
  }

  function note(rel: string): void {
    pending.add(rel)
    heard += 1
  }

  function doubt(): void {
    inDoubt = true
    heard += 1
  }

  /** Whether an event at `rel` can change the index. */
  function matters(rel: string, event: "rename" | "change"): boolean {
    const kind = sourceFiles.expected(rel)
    if (kind === "none") return false
    if (kind !== "other") return true
    if (event === "change") return false
    if (sourceFiles.classify(rel) === "directory") return true
    try {
      // It may have been a directory with indexed files in it.
      return (readStore()?.listFiles({ under: rel, limit: 1 }).length ?? 0) > 0
    } catch {
      return true
    }
  }

  function hear(rel: string, event: "rename" | "change"): void {
    if (disposed || !matters(rel, event)) return
    if (sourceFiles.expected(rel) === "rules") sourceFiles.refresh()
    note(rel)
    updateWhenQuiet()
  }

  let quiet: ReturnType<typeof setTimeout> | null = null
  function updateWhenQuiet(): void {
    if (quiet) clearTimeout(quiet)
    quiet = setTimeout(() => {
      quiet = null
      if (!disposed && reflected < heard) void update()
    }, QUIET_MS)
    quiet.unref?.()
  }

  let wantsWatch = opts.watch === true
  let watcher: Watcher | null = null
  let cannotWatch = false

  function maybeWatch(): void {
    if (!wantsWatch || watcher || cannotWatch || disposed) return
    watcher = (opts.startWatcher ?? startWatcher)(canonicalRoot, {
      onChange: hear,
      onLost(stopped) {
        if (disposed) return
        if (stopped) {
          watcher = null
          cannotWatch = true
        }
        doubt()
        updateWhenQuiet()
      },
    })
    cannotWatch = watcher === null
    // Whatever happened before now, it did not report.
    if (watcher) doubt()
  }

  // ---- updating ----

  let updating: Promise<void> | null = null

  /** Bring the index up to date with what was heard of until now, or with everything. */
  function update(everything = false): Promise<void> {
    assertActive()
    if (!updating) {
      opts.onBusy?.(true)
      updating = runUpdate(everything).finally(() => {
        updating = null
        opts.onBusy?.(false)
      })
      // Whoever waits for it sees the failure; it is also kept for the coverage.
      updating.catch(() => undefined)
    }
    return updating
  }

  async function runUpdate(everything: boolean): Promise<void> {
    if (quiet) clearTimeout(quiet)
    quiet = null
    const upTo = heard
    const wasInDoubt = inDoubt
    const compareAll = everything || inDoubt || pending.size > MANY_PATHS
    const paths = [...pending]
    pending.clear()
    inFlight = paths
    inDoubt = false
    isChecking = wasInDoubt
    const startedAt = now()
    let wasBuilt = false
    try {
      const active = startedWriter()
      wasBuilt = isBuilt()
      let report = compareAll
        ? await (wasBuilt ? active.sync("all") : inBuildTurn(() => active.sync("all")))
        : await active.sync(paths)
      assertActive()
      // What was written in a directory between looking there and watching it went
      // unreported. New ones are rare after the first look.
      const fresh = watcher?.cover(report.directories) ?? []
      if (fresh.length > 0) {
        const again = await active.sync(compareAll ? "all" : fresh)
        assertActive()
        if ((watcher?.cover(again.directories) ?? []).length > 0) doubt()
        report = { ...again, failure: again.failure ?? report.failure }
      }
      reflected = Math.max(reflected, upTo)
      failure = report.failure
      if (failure) failedAt = now()
      if (compareAll) {
        // A first build says nothing about what comparing takes.
        checkTook = wasBuilt ? now() - startedAt : 0
        checkedAt = now()
      }
    } catch (error) {
      if (disposed) throw error
      for (const rel of paths) pending.add(rel)
      inDoubt ||= wasInDoubt
      failure = messageOf(error)
      failedAt = now()
      if (error instanceof CodeGraphUnavailableError) unavailable = error
      throw error
    } finally {
      inFlight = []
      isChecking = false
    }
  }

  /** Whether a first build has finished, in this process or another. */
  function isBuilt(): boolean {
    const store = readStore()
    if (!store) return false
    return store.fact("building") === null && (checkedAt !== null || store.fileCounts().indexed > 0)
  }

  async function refresh({ waitMs, signal }: QueryOptions = {}): Promise<void> {
    assertActive()
    signal?.throwIfAborted()
    if (unavailable) throw unavailable
    prepareRoot()
    maybeWatch()
    const since = checkedAt === null ? Infinity : now() - checkedAt
    if (!watcher && !inDoubt)
      if (since >= Math.max(UNWATCHED_CHECK_MS, checkTook * UNWATCHED_CHECK_SHARE)) doubt()
    // Files an environment failure kept out are looked at again, but not by every question.
    if (failure && reflected >= heard && now() - failedAt >= RETRY_MS) heard += 1

    const wanted = heard
    if (reflected >= wanted) {
      if (since >= WATCHED_CHECK_MS) void update(true)
      return
    }
    const limit = waitMs ?? (checkedAt === null ? FIRST_WAIT_MS : CHANGE_WAIT_MS)
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const over = new Promise<"over">((resolve, reject) => {
      timer = setTimeout(() => resolve("over"), limit)
      onAbort = () => reject(signal!.reason)
      signal?.addEventListener("abort", onAbort, { once: true })
    })
    over.catch(() => undefined)
    try {
      while (reflected < wanted) if ((await Promise.race([update(), over])) === "over") return
    } catch (error) {
      assertActive()
      if (signal?.aborted || unavailable) throw error
      // What was indexed before still answers, with the failure in its coverage.
      if ((readStore()?.fileCounts().indexed ?? 0) === 0) throw error
    } finally {
      clearTimeout(timer)
      if (onAbort) signal?.removeEventListener("abort", onAbort)
    }
  }

  // ---- answering ----

  const NO_FILES = { indexed: 0, pending: 0, skipped: 0, incomplete: 0 }

  function standing(): Answer {
    const store = readStore()
    const { revision, files, isFirst } = store
      ? store.read(() => ({
          revision: store.revision(),
          files: store.fileCounts(),
          isFirst: store.fact("building") !== null,
        }))
      : { revision: 0, files: NO_FILES, isFirst: true }
    const building = isFirst || (checkedAt === null && files.indexed === 0)
    return {
      revision,
      coverage: {
        building,
        unchecked: !building && (inDoubt || isChecking),
        stale: [...new Set([...inFlight, ...pending])].sort(),
        files,
        failure,
      },
    }
  }

  function lookup(store: IndexReader | null, target: string): Lookup {
    if (!store) return { node: null, candidates: [] }
    const exact = store.nodeById(target)
    if (exact) return { node: exact, candidates: [] }
    for (const find of [store.nodesByQualifiedName, store.nodesByName]) {
      const found = find(target, MAX_CANDIDATES)
      if (found.length === 1) return { node: found[0]!, candidates: [] }
      if (found.length > 1) return { node: null, candidates: found }
    }
    return { node: null, candidates: [] }
  }

  /**
   * Ask once; when that turns up a change nobody had reported, bring the index up
   * to date and ask again.
   */
  async function answer<T>(options: QueryOptions, ask: () => Promise<T>): Promise<T> {
    await refresh(options)
    const before = heard
    const first = await ask()
    if (heard === before) return first
    await refresh(options)
    return ask()
  }

  async function search(
    query: string,
    options: SearchOptions = {}
  ): Promise<Answer & { hits: SearchHit[] }> {
    const { limit = DEFAULT_LIMIT, maxChars = DEFAULT_CHARS, signal } = options
    return answer(options, async () => {
      const hits: SearchHit[] = []
      const store = readStore()
      const words = queryWords(query)
      if (store && limit > 0)
        for (const { node, match, hash } of candidates(
          store,
          query,
          options,
          Math.max(20, limit * 2)
        )) {
          const text = await texts.read(node.file_path, hash)
          signal?.throwIfAborted()
          assertActive()
          // A hit in a file that has changed since would show the wrong lines: the
          // next one takes its place, and the file is named as not up to date.
          if (!text) note(node.file_path)
          else hits.push({ node, match, hash, source: excerptOf(text, node, maxChars, words) })
          if (hits.length === limit) break
        }
      return { ...standing(), hits }
    })
  }

  return {
    root,
    refresh,
    search,

    reportChanges(paths) {
      if (disposed || !canonicalRoot) return
      for (const absolute of paths) {
        const rel = path.relative(canonicalRoot, canonicalisePartial(absolute))
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue
        hear(rel.split(path.sep).join("/"), "rename")
      }
    },

    inspect: (target, options = {}) =>
      answer(options, async () => {
        const store = readStore()
        const found = lookup(store, target)
        const hash = found.node && store!.file(found.node.file)?.content_hash
        let source: Excerpt | null = null
        if (found.node && hash && found.node.kind !== "file") {
          const text = await texts.read(found.node.file_path, hash)
          options.signal?.throwIfAborted()
          assertActive()
          if (text) source = excerptOf(text, found.node, options.maxChars ?? DEFAULT_CHARS)
          else note(found.node.file_path)
        }
        return { ...standing(), ...found, source }
      }),

    async traverse(target, { direction, waitMs, signal, ...options }) {
      await refresh({ ...(waitMs !== undefined ? { waitMs } : {}), ...(signal ? { signal } : {}) })
      const store = readStore()
      if (!store) return { ...standing(), node: null, candidates: [], traversal: null }
      return store.read(() => {
        const found = lookup(store, target)
        const traversal = found.node && graphOf(store)[direction](found.node.key, options)
        return { ...standing(), ...found, traversal }
      })
    },

    async files({ after, limit, under, troubled, ...options }) {
      await refresh(options)
      const page =
        readStore()?.listFiles({
          limit: limit + 1,
          ...(after !== undefined ? { after } : {}),
          ...(under !== undefined ? { under } : {}),
          ...(troubled ? { troubled } : {}),
        }) ?? []
      const files = page.slice(0, limit)
      return {
        ...standing(),
        files,
        next: page.length > limit ? files[files.length - 1]!.path : null,
      }
    },

    async status() {
      if (!disposed && !unavailable) refresh({ waitMs: 0 }).catch(() => undefined)
      return {
        ...standing(),
        root,
        watching: watcher !== null,
        ...(unavailable ? { unavailable: unavailable.message } : {}),
      }
    },

    statistics: async () =>
      readStore()?.stats() ?? { fileCount: 0, nodeCount: 0, relationCount: 0, languages: {} },

    isBusy: () => updating !== null,

    watch() {
      wantsWatch = true
      if (canonicalRoot) maybeWatch()
    },

    dispose() {
      if (disposed) return
      disposed = true
      if (quiet) clearTimeout(quiet)
      watcher?.dispose()
      watcher = null
      // The writer gives up its lease and closes its own connection.
      writer?.dispose()
      writer = null
      closeReader()
      try {
        memory?.close()
      } catch {
        /* already closed */
      }
      memory = null
      graph = null
      pending.clear()
    },
  }
}
