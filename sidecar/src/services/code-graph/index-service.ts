// A repository's code-graph index, as one process sees it.
//
// Lazy: nothing is parsed until the first query (`ensureIndexed`). The on-disk
// `.cognia/codegraph.db` persists across sessions, so a warm start is a
// content-hash delta rather than a full re-parse. `syncStale` keeps the graph
// current between tool calls (and is driven by the optional watcher), surfacing
// a ⚠️ banner for files pending re-index.
//
// Writing is the writer's (`index-writer.ts`): for a file-backed index it runs
// on its own thread, so walking, parsing and committing never hold up the
// thread that serves agent sessions. This side keeps the watcher, the pending
// set and a read-only connection for queries, which SQLite's WAL lets run
// while the writer commits. An in-memory index is invisible to another
// thread, so its writer runs here, on the same store; so does every writer
// where a thread cannot start.

import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"

import { canonicalisePartial } from "../../platform/fs/paths.ts"
import { isSupportedFile } from "./languages/index.ts"
import {
  createIndexWriter,
  isBunHashRuntime,
  MAX_FILE_BYTES,
  resolveConfinedSourcePath,
} from "./index-writer.ts"
import type {
  BunHashRuntime,
  ExtractionEvent,
  IndexWriter,
  WriterFiles,
  WriterSyncReport,
} from "./index-writer.ts"
import { IndexLayoutNotReadyError } from "./store-sqlite.ts"
import { CodeGraphUnavailableError, createStore } from "./store.ts"
import { startWatcher, type Watcher } from "./watcher.ts"
import * as graph from "./graph.ts"
import type { Traversal } from "./graph.ts"
import type { CodeGraphStore, FileRecord, GraphNode, SearchHit, StoreStats } from "./store.ts"

export type { BunHashRuntime } from "./index-writer.ts"

const SYNC_THROTTLE_MS = 1500

/** Where a file-backed index's writer runs. */
export type WriterPlacement = "worker" | "thread"

export interface IndexServiceOptions {
  root: string
  /** The SQLite index file; omitted: `<root>/.cognia/codegraph.db`. ":memory:" keeps it in memory. */
  dbPath?: string
  watch?: boolean
  now?: () => number
  /** Omitted: `globalThis.Bun`. Null: always node:fs/crypto. */
  bunRuntime?: Partial<BunHashRuntime> | null
  /** Experimental: two process-wide extraction threads; omitted defaults to serial. */
  extractionWorkers?: 0 | 2
  /** Pin discovery order for reproducible comparisons; omitted preserves glob order. */
  fileOrder?: "lexical"
  /** Bounded, content-free diagnostics for controlled extraction experiments. */
  onExtraction?: (event: ExtractionEvent) => void
  /**
   * Where a file-backed index is written. Omitted: on a worker thread, unless
   * a test seam (`now`, `bunRuntime`) that cannot cross threads is set. An
   * in-memory index is always written in this thread.
   */
  writer?: WriterPlacement
  /** Where the writer ended up, once it starts: "fallback" when its thread could not. */
  onWriter?: (placement: WriterPlacement | "fallback") => void
}

export interface IndexStatus extends Omit<StoreStats, "binding"> {
  /** "sqlite?" before the first query opens the store. */
  binding: string
  /** Why the code domain is unavailable (no SQLite binding, or an unopenable index). */
  unavailable?: string
  /** Where the index is written, once the writer runs. */
  writer?: WriterPlacement
  /** Why the writer runs on this thread, where it holds up everything else, instead of its own. */
  writerFallback?: string
  indexed: boolean
  root: string
  watching: boolean
  pending: number
}

/** The query surface the code-graph tools call. */
export interface CodeGraphIndex {
  ensureIndexed(): Promise<void>
  /** Re-index what changed since the last sync; resolves to the changed-file count. */
  syncStale(): Promise<number>
  /** Full-text hits over symbols and Markdown sections, best first. */
  search(query: unknown, opts?: { kind?: string; limit?: number }): SearchHit[]
  getNode(idOrQname: string): GraphNode | null
  /** The indexed file record (content hash, language), or null. */
  getFile(path: string): FileRecord | null
  snippetFor(node: GraphNode | null | undefined): string
  callers(id: string, depth?: number): Traversal
  callees(id: string, depth?: number): Traversal
  impact(id: string, depth?: number): Traversal
  files(): FileRecord[]
  status(): IndexStatus
  /** Cheap, unlike `status()`, whose counts read every edge and reference. */
  progress(): IndexProgress
  /** ⚠️ banner text for files pending re-index, or "" when current. */
  stalenessBanner(): string
}

/** What a search needs to know about an index, without counting the whole graph. */
export interface IndexProgress {
  /** Files indexed so far (by this process or another one writing the same file). */
  files: number
  /** Files changed on disk and not yet re-indexed. */
  pending: number
  /** Why the code domain is unavailable, when it is. */
  unavailable?: string
}

export interface IndexService extends CodeGraphIndex {
  root: string
  readonly binding: string
  /** Start the watcher (once indexed) for a holder that wants one. */
  watch(): void
  dispose(): void
}

/** How long a caller waits for an index before answering that it is still being built. */
export const INDEX_WAIT_MS = 20_000

/**
 * Bring `index` up to date, waiting at most `waitMs`: true once it is, false
 * while it is still being built. A sync that outlives the wait carries on;
 * its failure, if any, is the next caller's to see.
 */
export async function syncWithin(index: CodeGraphIndex, waitMs: number): Promise<boolean> {
  const sync = index.syncStale().then(() => true as const)
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), waitMs)
  })
  try {
    return await Promise.race([sync, waited])
  } finally {
    clearTimeout(timer)
    // A rejection after the wait is not this caller's; keep it from going unhandled.
    sync.catch(() => undefined)
  }
}

/** The answer while an index is still being built: how far it is, and what to do meanwhile. */
export function stillBuildingReason(files: number): string {
  return `the code index of this repository is still being built (${files.toLocaleString("en-US")} files indexed so far); use the other sources or read files directly, and try again in a few minutes`
}

export function createIndexService(opts: IndexServiceOptions): IndexService {
  const root = path.resolve(opts.root)
  const now = opts.now ?? Date.now
  const runtimeCandidate =
    opts.bunRuntime === undefined
      ? (globalThis as { Bun?: Partial<BunHashRuntime> }).Bun
      : opts.bunRuntime
  const bunRuntime = isBunHashRuntime(runtimeCandidate) ? runtimeCandidate : null
  const dbPath = opts.dbPath ?? path.join(root, ".cognia", "codegraph.db")
  const testSeams = opts.now !== undefined || opts.bunRuntime !== undefined
  let wantsWatch = opts.watch === true

  /** The connection queries read; for an in-memory index, the writer's own store. */
  let reader: CodeGraphStore | null = null
  let readerIno: number | null = null
  let writer: IndexWriter | null = null
  let writerStarting: Promise<IndexWriter> | null = null
  let writerPlacement: WriterPlacement | undefined
  let writerFallback: string | undefined
  /** Where the index lives, once decided: the file, or ":memory:" when it cannot be kept safely. */
  let cachePath: string | null = null
  // Set once opening the store has failed for good: every later query
  // reports the same reason instead of deleting and rebuilding the index again.
  let unavailable: CodeGraphUnavailableError | null = null
  let initPromise: Promise<void> | null = null
  let indexed = false
  let watcher: Watcher | null = null
  let lastSyncAt = 0
  let disposed = false
  let syncing: Promise<number> | null = null
  /** files known-changed (from the watcher) awaiting re-index → drives the banner */
  const pendingPaths = new Set<string>()
  let oversizedPaths = new Set<string>()
  let canonicalRoot: string | undefined

  // Direct snippet reads must never follow a file or directory symlink below
  // the selected root, including a path from a persisted graph.
  function sourcePath(rel: string): string | null {
    try {
      canonicalRoot ??= fs.realpathSync(root)
    } catch {
      return null
    }
    return resolveConfinedSourcePath(canonicalRoot, rel)
  }

  function assertActive(): void {
    if (disposed) throw new Error("code graph index is disposed")
  }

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
            throw new Error("CodeGraph cache must not follow symlinks")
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

  function noteUnavailable(error: unknown): void {
    if (error instanceof CodeGraphUnavailableError) unavailable = error
  }

  /** A writer in this thread, over `store` when the caller already holds it. */
  function threadWriter(store?: CodeGraphStore): IndexWriter {
    return createIndexWriter({
      root,
      dbPath: resolveCachePath(),
      now,
      bunRuntime,
      ...(opts.extractionWorkers !== undefined
        ? { extractionWorkers: opts.extractionWorkers }
        : {}),
      ...(opts.fileOrder ? { fileOrder: opts.fileOrder } : {}),
      ...(opts.onExtraction ? { onExtraction: opts.onExtraction } : {}),
      ...(store ? { store } : {}),
    })
  }

  function observeWriter(placement: WriterPlacement | "fallback"): void {
    writerPlacement = placement === "worker" ? "worker" : "thread"
    try {
      opts.onWriter?.(placement)
    } catch {
      /* Diagnostics cannot affect indexing. */
    }
  }

  async function startWriter(): Promise<IndexWriter> {
    const target = resolveCachePath()
    if (target === ":memory:") {
      // One store for both sides: nothing else could see an in-memory index.
      let store: CodeGraphStore
      try {
        store = createStore({ dbPath: target })
      } catch (error) {
        noteUnavailable(error)
        throw error
      }
      reader = store
      observeWriter("thread")
      return threadWriter(store)
    }
    const placement = opts.writer ?? (testSeams ? "thread" : "worker")
    if (placement === "worker") {
      try {
        const { spawnIndexWriterWorker } = await import("./index-writer-worker.ts")
        const spawned = await spawnIndexWriterWorker({
          root,
          dbPath: target,
          ...(opts.extractionWorkers !== undefined
            ? { extractionWorkers: opts.extractionWorkers }
            : {}),
          ...(opts.fileOrder ? { fileOrder: opts.fileOrder } : {}),
          ...(opts.onExtraction ? { onExtraction: opts.onExtraction } : {}),
        })
        observeWriter("worker")
        return spawned
      } catch (error) {
        // A host where the thread cannot start writes in this one instead,
        // and says so: a packaged host that lost its worker file still works,
        // only slowly, which nobody would look for.
        writerFallback = error instanceof Error ? error.message : String(error)
        observeWriter("fallback")
        return threadWriter()
      }
    }
    observeWriter("thread")
    return threadWriter()
  }

  async function writerFor(): Promise<IndexWriter> {
    assertActive()
    if (writer) return writer
    writerStarting ??= startWriter().then(
      (started) => {
        writerStarting = null
        if (disposed) {
          started.dispose()
          throw new Error("code graph index is disposed")
        }
        writer = started
        return started
      },
      (error: unknown) => {
        writerStarting = null
        throw error
      }
    )
    return writerStarting
  }

  /**
   * The read connection, opened once a writer has laid the file out (this
   * process's or another's). Null until then. Reopened when the file was
   * replaced (a layout reset or a corrupt-file rebuild).
   */
  function readStore(): CodeGraphStore | null {
    if (unavailable) return null
    const target = cachePath ?? resolveCachePath()
    if (target === ":memory:") return reader
    let ino: number | null
    try {
      ino = fs.statSync(target).ino
    } catch {
      ino = null
    }
    if (reader && readerIno === ino) return reader
    if (reader) {
      try {
        reader.close()
      } catch {
        /* the old file is gone */
      }
      reader = null
    }
    if (ino === null) return null
    try {
      reader = createStore({ dbPath: target, reader: true })
      readerIno = ino
    } catch (error) {
      noteUnavailable(error)
      if (!(error instanceof IndexLayoutNotReadyError)) {
        // A file another writer holds mid-reset, or a binding problem the
        // writer reports; queries wait for the next sync either way.
      }
      reader = null
    }
    return reader
  }

  /** The open store; the query methods run only after `ensureIndexed()`. */
  function openStore(): CodeGraphStore {
    assertActive()
    const store = indexed ? readStore() : null
    if (!store) throw new Error("code graph is not indexed; await ensureIndexed() first")
    return store
  }

  function applyReport(report: WriterSyncReport): void {
    oversizedPaths = new Set(report.oversized)
  }

  async function runWriter(files: WriterFiles): Promise<WriterSyncReport> {
    const active = await writerFor()
    try {
      const report = await active.sync(files)
      assertActive()
      applyReport(report)
      return report
    } catch (error) {
      noteUnavailable(error)
      throw error
    }
  }

  /** Full build (or warm delta): index every changed/new file, drop the gone. */
  async function buildAll(): Promise<void> {
    await runWriter("all")
    indexed = true
    lastSyncAt = now()
  }

  function maybeStartWatcher(): void {
    assertActive()
    if (!wantsWatch || watcher || !indexed) return
    watcher = startWatcher(root, {
      accept: (abs) => isSupportedFile(abs) || path.basename(abs) === ".gitignore",
      onChange: (absPaths) => {
        for (const abs of absPaths) {
          const rel = toRel(abs)
          if (rel) pendingPaths.add(rel)
        }
      },
    })
  }

  async function ensureIndexed(): Promise<void> {
    assertActive()
    if (unavailable) throw unavailable
    if (!initPromise) {
      initPromise = buildAll()
        .then(() => maybeStartWatcher())
        .catch((err: unknown) => {
          initPromise = null
          throw err
        })
    }
    return initPromise
  }

  /**
   * Re-index files known/likely changed since the last sync. When the watcher
   * is active this processes only its pending set; otherwise it throttled-walks
   * for content-hash deltas. With nothing to re-index it still relinks what
   * an earlier writer left dirty.
   */
  async function performSync(): Promise<number> {
    await ensureIndexed()
    if (pendingPaths.size > 0 || now() - lastSyncAt >= SYNC_THROTTLE_MS) {
      const pending = [...pendingPaths]
      const fullScan =
        pending.length === 0 || pending.some((rel) => path.basename(rel) === ".gitignore")
      pendingPaths.clear()
      try {
        const report = await runWriter(fullScan ? "all" : pending)
        if (fullScan) lastSyncAt = now()
        return report.changed
      } catch (error) {
        for (const rel of pending) pendingPaths.add(rel)
        throw error
      }
    }
    // Reading first is free; the writer, and its lease, only when there is work.
    if (!readStore()?.resolutionCurrent()) await runWriter("none")
    return 0
  }

  async function syncStale(): Promise<number> {
    assertActive()
    syncing ??= performSync().finally(() => {
      syncing = null
    })
    return syncing
  }

  /** Verbatim source for a node's line range, cached per file+hash. */
  function getSnippet(node: GraphNode | null | undefined): string {
    if (!node || node.kind === "file") return ""
    const rel = node.file_path
    const lines = readLines(rel)
    if (!lines) return ""
    const start = Math.max(1, node.start_line)
    const end = Math.min(lines.length, node.end_line || start)
    return lines.slice(start - 1, end).join("\n")
  }

  function readLines(rel: string): string[] | null {
    const fileRec = indexed ? readStore()?.getFile(rel) : null
    if (!fileRec) return null
    try {
      const abs = sourcePath(rel)
      if (abs && fs.statSync(abs).size <= MAX_FILE_BYTES) {
        const bytes = fs.readFileSync(abs)
        const hash = bunRuntime
          ? new bunRuntime.CryptoHasher("sha1").update(bytes).digest("hex")
          : crypto.createHash("sha1").update(bytes).digest("hex")
        if (bytes.length <= MAX_FILE_BYTES && hash === fileRec.content_hash) {
          return bytes.toString("utf-8").split(/\r?\n/)
        }
      }
    } catch {
      // A file may be replaced between discovery and reading.
    }
    pendingPaths.add(rel)
    return null
  }

  function toRel(abs: string): string | null {
    const rel = path.relative(root, abs)
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null
    return rel.split(path.sep).join("/")
  }

  // ---- query surface (consumed by the code-graph tools) ----

  return {
    root,
    get binding() {
      return reader?.binding ?? "sqlite?"
    },

    ensureIndexed,
    syncStale,

    search(query, { kind, limit }: { kind?: string; limit?: number } = {}) {
      return openStore().searchNodes(query, { kind, limit })
    },
    getNode(idOrQname) {
      return openStore().getNode(idOrQname)
    },
    getFile(rel) {
      return openStore().getFile(rel)
    },
    snippetFor(node) {
      return getSnippet(node)
    },
    callers(id, depth) {
      return graph.callers(openStore(), id, depth)
    },
    callees(id, depth) {
      return graph.callees(openStore(), id, depth)
    },
    impact(id, depth) {
      return graph.impact(openStore(), id, depth)
    },
    files() {
      return openStore().allFiles()
    },

    status() {
      const store = indexed ? readStore() : null
      const s: Omit<IndexStatus, "indexed" | "root" | "watching" | "pending"> = store
        ? store.stats()
        : {
            fileCount: 0,
            nodeCount: 0,
            edgeCount: 0,
            unresolvedCount: 0,
            languages: {},
            binding: this.binding,
          }
      return {
        indexed,
        root,
        watching: !!watcher?.supported,
        pending: pendingPaths.size,
        ...(writerPlacement ? { writer: writerPlacement } : {}),
        ...(writerFallback ? { writerFallback } : {}),
        ...(unavailable ? { unavailable: unavailable.message } : {}),
        ...s,
      }
    },

    progress() {
      // Not only once indexed: while another writer builds, its files show here.
      let files = 0
      try {
        files = readStore()?.fileCount() ?? 0
      } catch {
        /* the count is only a progress hint */
      }
      return {
        files,
        pending: pendingPaths.size,
        ...(unavailable ? { unavailable: unavailable.message } : {}),
      }
    },

    stalenessBanner() {
      const skipped =
        oversizedPaths.size > 0
          ? `⚠️ ${oversizedPaths.size} source file(s) skipped because they exceed 5 MiB.`
          : ""
      if (pendingPaths.size === 0) return skipped
      const sample = [...pendingPaths].slice(0, 5).join(", ")
      return (
        `⚠️ ${pendingPaths.size} file(s) changed on disk and are pending re-index ` +
        `(${sample}${pendingPaths.size > 5 ? ", …" : ""}). Read them directly for current content.` +
        (skipped ? ` ${skipped}` : "")
      )
    },

    watch() {
      wantsWatch = true
      if (!disposed) maybeStartWatcher()
    },

    dispose() {
      if (disposed) return
      disposed = true
      try {
        watcher?.dispose()
      } catch {
        /* ignore */
      }
      watcher = null
      // The writer releases its lease and closes its own connection.
      writer?.dispose()
      writer = null
      try {
        reader?.close()
      } catch {
        /* ignore */
      }
      reader = null
      initPromise = null
      indexed = false
      oversizedPaths.clear()
      pendingPaths.clear()
    },
  }
}
