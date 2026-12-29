// The code index's writer: everything that changes `.cognia/codegraph.db`.
//
// It walks the repository, hashes and extracts changed files, writes them,
// drops files that went away and relinks the references those writes left
// dirty (`resolver-pass.ts`). The index service runs it on a worker thread
// for a file-backed index (`index-writer-worker.ts`), so none of that work,
// nor the disk waits of its commits, holds up the thread that serves agent
// sessions; an in-memory index has no file another thread could open, so its
// writer runs in-thread.
//
// Several processes open the same file: the desktop sidecar, a CLI, the tool
// bridge each external agent engine starts. Only one writes at a time. Before
// it writes, a writer takes the index's write lease (`write_lease`), renews it
// while it works and gives it up when the sync is done. A writer that finds
// another one's live lease waits for it rather than building the same index
// a second time; a lease left by a writer that died expires.

import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import crypto from "node:crypto"
import { randomUUID } from "node:crypto"
import fastGlob from "fast-glob"

import { loadIgnoreGlobs } from "../../platform/fs/gitignore.ts"
import { isSecretPath } from "../../platform/fs/secret-paths.ts"
import { isSupportedFile, languageFor } from "./languages/index.ts"
import { extractFile } from "./extractor.ts"
import type { ExtractResult } from "./extractor.ts"
import type { ExtractionPool } from "./extraction-pool.ts"
import { stagedResourceDir, standaloneResourceDir } from "./resources.ts"
import { resolvePending } from "./resolver-pass.ts"
import { createStore, isSqliteBusy } from "./store.ts"
import type { CodeGraphStore } from "./store.ts"

/** Files larger than this are not indexed. */
export const MAX_FILE_BYTES = 5 * 1024 * 1024
/** A lease not renewed for this long belongs to a writer that died. */
export const WRITE_LEASE_TTL_MS = 60_000
/** How often a working writer renews its lease. */
const LEASE_RENEW_MS = 10_000
/** How often a writer waiting on another one's lease looks again. */
const LEASE_POLL_MS = 1_000
/** Waits between attempts to open a file another connection holds. */
const OPEN_RETRY_MS = 50
/** Attempts before giving up on a file that stays held (about a minute). */
const OPEN_ATTEMPTS = 1_200

interface BunCryptoHasher {
  update(bytes: Uint8Array): BunCryptoHasher
  digest(encoding: "hex"): string
}

/** Bun's file and hashing primitives, preferred over node:fs/crypto when whole. */
export interface BunHashRuntime {
  file(path: string): { bytes(): Promise<Uint8Array> }
  CryptoHasher: new (algorithm: string) => BunCryptoHasher
}

export function isBunHashRuntime(
  candidate: Partial<BunHashRuntime> | null | undefined
): candidate is BunHashRuntime {
  return typeof candidate?.file === "function" && typeof candidate?.CryptoHasher === "function"
}

/** How a sequence of indexing events looks to a controlled experiment; content-free. */
export type ExtractionEvent = "worker" | "serial" | "fallback"

export interface IndexWriterOptions {
  root: string
  /** The index file, already checked safe by the caller, or ":memory:". */
  dbPath: string
  now?: () => number
  /** Omitted: `globalThis.Bun`. Null: always node:fs/crypto. */
  bunRuntime?: Partial<BunHashRuntime> | null
  /** Experimental: two process-wide extraction threads; omitted defaults to serial. */
  extractionWorkers?: 0 | 2
  /** Pin discovery order for reproducible comparisons; omitted preserves glob order. */
  fileOrder?: "lexical"
  onExtraction?: (event: ExtractionEvent) => void
  /** The store to write, when the caller already opened it (an in-memory index). */
  store?: CodeGraphStore
  /** Waits between lease checks; tests shorten it. */
  leasePollMs?: number
  /** How the store opens (tests stand in a busy file); omitted: `createStore`. */
  openStore?: (dbPath: string) => CodeGraphStore
}

/** Which files a sync looks at. */
export type WriterFiles =
  /** Walk every file: a first build, or a periodic rescan for changes a watcher missed. */
  | "all"
  /** Only these repository-relative paths (a watcher's changes). */
  | readonly string[]
  /** No file: only relink what earlier writes left dirty. */
  | "none"

export interface WriterSyncReport {
  /** Files written or dropped. */
  changed: number
  /** Files skipped for exceeding {@link MAX_FILE_BYTES}, as of this sync. */
  oversized: string[]
  /** Whether this sync waited for another writer's lease first. */
  waitedForLease: boolean
}

export interface IndexWriter {
  /** Bring the index up to date with `files`, then relink what the writes left dirty. */
  sync(files: WriterFiles): Promise<WriterSyncReport>
  dispose(): void
}

/**
 * Resolve a repo-relative source path below `canonicalRoot` without following
 * any file or directory symlink or exposing secret paths.
 */
export function resolveConfinedSourcePath(canonicalRoot: string, rel: string): string | null {
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).some((part) => !part || part.startsWith(".")))
    return null
  try {
    const expected = path.join(canonicalRoot, rel)
    if (isSecretPath(expected)) return null
    if (fs.realpathSync(expected) !== expected || !fs.lstatSync(expected).isFile()) return null
    return expected
  } catch {
    return null
  }
}

export function createIndexWriter(opts: IndexWriterOptions): IndexWriter {
  const root = path.resolve(opts.root)
  const now = opts.now ?? Date.now
  const leasePollMs = opts.leasePollMs ?? LEASE_POLL_MS
  const runtimeCandidate =
    opts.bunRuntime === undefined
      ? (globalThis as { Bun?: Partial<BunHashRuntime> }).Bun
      : opts.bunRuntime
  const bunRuntime = isBunHashRuntime(runtimeCandidate) ? runtimeCandidate : null
  const owner = randomUUID()
  const workersEnabled =
    (opts.extractionWorkers ?? (process.env.COGNIA_CODE_INDEX_WORKERS === "2" ? 2 : 0)) === 2 &&
    // In a bundle or a compiled executable the pool's module URL names the
    // whole program, not a worker entry.
    !standaloneResourceDir() &&
    !stagedResourceDir()

  let store: CodeGraphStore | null = opts.store ?? null
  let disposed = false
  let pool: ExtractionPool | null = null
  let workerFailed = false
  let serialTail: Promise<unknown> = Promise.resolve()
  let holdsLease = false
  let renewedAt = 0
  let canonicalRoot: string | undefined
  const oversizedPaths = new Set<string>()

  function assertActive(): void {
    if (disposed) throw new Error("code graph index is disposed")
  }

  /** The open store; `sync` opens it first (`openWhenFree`). */
  function openStore(): CodeGraphStore {
    assertActive()
    if (!store) throw new Error("code graph writer store is not open")
    return store
  }

  /**
   * Open the store, which may reset an old layout or a corrupt file.
   * Another process opening the same new file at the same moment can make
   * the open fail busy at once; that is a wait, never a reason to fail.
   */
  async function openWhenFree(): Promise<CodeGraphStore> {
    for (let attempt = 1; ; attempt += 1) {
      assertActive()
      if (store) return store
      try {
        store = opts.openStore ? opts.openStore(opts.dbPath) : createStore({ dbPath: opts.dbPath })
        return store
      } catch (error) {
        if (!isSqliteBusy(error) || attempt >= OPEN_ATTEMPTS) throw error
      }
      await new Promise((resolve) => setTimeout(resolve, OPEN_RETRY_MS))
    }
  }

  // Discovery and direct reads must never follow a file or directory symlink
  // below the selected root, including a path from a persisted graph.
  function sourcePath(rel: string): string | null {
    try {
      canonicalRoot ??= fs.realpathSync(root)
    } catch {
      return null
    }
    return resolveConfinedSourcePath(canonicalRoot, rel)
  }

  function observeExtraction(event: ExtractionEvent): void {
    try {
      opts.onExtraction?.(event)
    } catch {
      /* Diagnostics cannot affect indexing. */
    }
  }

  async function extract(rel: string, source: string): Promise<ExtractResult> {
    assertActive()
    if (workersEnabled && !workerFailed) {
      try {
        if (!pool) {
          const { acquireExtractionPool } = await import("./extraction-pool.ts")
          assertActive()
          pool ??= acquireExtractionPool()
        }
        const result = await pool.extract(rel, source)
        assertActive()
        observeExtraction("worker")
        return result
      } catch {
        assertActive()
        // Only pure extraction is replayed. Stores and resolution never run
        // in extraction threads, and a failed pool stays off for this writer.
        workerFailed = true
        observeExtraction("fallback")
        pool?.dispose()
        pool = null
      }
    }
    if (!workerFailed) {
      observeExtraction("serial")
      return extractFile(rel, source)
    }
    const result = serialTail.then(() => {
      assertActive()
      observeExtraction("serial")
      return extractFile(rel, source)
    })
    serialTail = result.catch(() => undefined)
    return result
  }

  // ---- the write lease ----

  /** Wait until this writer holds the lease; true when another writer had it first. */
  async function takeLease(): Promise<boolean> {
    let waited = false
    for (;;) {
      assertActive()
      const current = await openWhenFree()
      const held = current.writeLease()
      // Look before writing: a read never waits on the other writer's commits.
      if (!held || held.owner === owner || held.expiresAt <= now()) {
        let acquired = false
        try {
          acquired = current.acquireWriteLease(owner, now(), WRITE_LEASE_TTL_MS)
        } catch (error) {
          // Two writers reaching for a free lease at once: one waits a turn.
          if (!isSqliteBusy(error)) throw error
        }
        if (acquired) {
          holdsLease = true
          renewedAt = now()
          return waited
        }
      }
      waited = true
      await new Promise((resolve) => setTimeout(resolve, leasePollMs))
    }
  }

  /** Renew the lease when due; a writer that lost it (it stalled past the TTL) stops writing. */
  function renewLease(): void {
    assertActive()
    if (now() - renewedAt < LEASE_RENEW_MS) return
    if (!openStore().acquireWriteLease(owner, now(), WRITE_LEASE_TTL_MS)) {
      holdsLease = false
      throw new Error("code graph writer lost its write lease to another process")
    }
    renewedAt = now()
  }

  function releaseLease(): void {
    if (!holdsLease) return
    holdsLease = false
    try {
      store?.releaseWriteLease(owner)
    } catch {
      // An unreleased lease expires on its own.
    }
  }

  // ---- indexing ----

  /** Walk the tree → repo-relative source paths we can extract. */
  async function listSourceFiles(): Promise<string[]> {
    const ignore = await loadIgnoreGlobs(root)
    const all = await fastGlob("**/*", {
      cwd: root,
      onlyFiles: true,
      dot: false,
      followSymbolicLinks: false,
      suppressErrors: true,
      ignore,
    })
    const supported = all.filter((rel) => isSupportedFile(rel))
    return opts.fileOrder === "lexical" ? supported.sort() : supported
  }

  async function hashFile(abs: string): Promise<{ hash: string; size: number; buf: Uint8Array }> {
    if (bunRuntime) {
      const buf = await bunRuntime.file(abs).bytes()
      const hash = new bunRuntime.CryptoHasher("sha1").update(buf).digest("hex")
      return { hash, size: buf.byteLength, buf }
    }
    const buf = await fsp.readFile(abs)
    return { hash: crypto.createHash("sha1").update(buf).digest("hex"), size: buf.length, buf }
  }

  /** Re-extract a single file into the store (or delete it when gone). */
  async function prepareOne(rel: string): Promise<() => boolean> {
    assertActive()
    const abs = sourcePath(rel)
    const existing = openStore().getFile(rel)
    const remove = () => {
      if (!existing) return false
      openStore().deleteFile(rel)
      return true
    }
    if (!abs) return remove
    let stat: fs.Stats
    try {
      stat = await fsp.stat(abs)
    } catch {
      return remove
    }
    if (stat.size > MAX_FILE_BYTES) {
      oversizedPaths.add(rel)
      return remove
    }
    const { hash, size, buf } = await hashFile(abs)
    assertActive()
    if (size > MAX_FILE_BYTES) {
      oversizedPaths.add(rel)
      return remove
    }
    oversizedPaths.delete(rel)
    if (existing && existing.content_hash === hash) return () => false
    const source = new TextDecoder().decode(buf)
    const result = await extract(rel, source)
    return () => {
      openStore().replaceFileGraph(rel, {
        nodes: result.nodes,
        edges: result.edges,
        unresolved: result.unresolved,
        file: {
          path: rel,
          content_hash: hash,
          language: result.language ?? languageFor(rel),
          size,
          modified_at: Math.floor(stat.mtimeMs),
          indexed_at: now(),
          node_count: result.nodes.length - 1,
          errors: result.errors.length ? JSON.stringify(result.errors) : null,
        },
      })
      return true
    }
  }

  async function indexFiles(paths: readonly string[]): Promise<number> {
    let changed = 0
    const width = workersEnabled && !workerFailed ? 2 : 1
    for (let i = 0; i < paths.length; i += width) {
      assertActive()
      const batch = paths.slice(i, i + width)
      const prepared = await Promise.all(batch.map(prepareOne))
      renewLease()
      // Worker completion order cannot change store insertion, ranking or
      // ambiguous-reference tie breaks. Commit in the original path order.
      for (const commit of prepared) if (commit()) changed++
    }
    return changed
  }

  async function sync(files: WriterFiles): Promise<WriterSyncReport> {
    assertActive()
    const waitedForLease = await takeLease()
    try {
      const current = openStore()
      let changed = 0
      if (files !== "none") {
        const onDisk = await listSourceFiles()
        const onDiskSet = new Set(onDisk)
        changed += await indexFiles(
          files === "all" ? onDisk : files.filter((rel) => onDiskSet.has(rel))
        )
        // Drop files removed from disk since the last index.
        for (const f of current.allFiles()) {
          if (!onDiskSet.has(f.path)) {
            current.deleteFile(f.path)
            changed++
          }
        }
        for (const rel of oversizedPaths) if (!onDiskSet.has(rel)) oversizedPaths.delete(rel)
      }
      // Relink what these writes left dirty, and what a writer before this one
      // left (the dirty names outlive it).
      await resolvePending(current, {
        stopped: () => disposed,
        yieldBetweenPages: async () => {
          renewLease()
          await new Promise<void>((resolve) => setImmediate(resolve))
        },
      })
      return { changed, oversized: [...oversizedPaths], waitedForLease }
    } finally {
      releaseLease()
    }
  }

  return {
    sync,
    dispose() {
      if (disposed) return
      disposed = true
      releaseLease()
      pool?.dispose()
      pool = null
      // A store the caller opened is the caller's to close.
      if (!opts.store) {
        try {
          store?.close()
        } catch {
          /* ignore */
        }
      }
      store = null
      oversizedPaths.clear()
    },
  }
}
