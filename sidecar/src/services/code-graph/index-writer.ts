// The code index's writer: everything that changes `.cognia/codegraph.db`.
//
// It finds out which files changed, reads them and replaces what they
// contribute (`model.ts`). A changed file costs one read and one transaction,
// however many files import it: no other file's rows depend on it, except which
// file an import means, and that only changes when files come, go or are moved,
// or the configuration that decides it does.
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

import type { ExtractionPool } from "./extraction-pool.ts"
import { extractFile } from "./extractor.ts"
import { languageFor } from "./languages/index.ts"
import { fileNode, lineCount, type ExtractedFile } from "./model.ts"
import { createModuleResolver, type ModuleResolver } from "./module-resolver.ts"
import { ParserUnavailableError } from "./parser.ts"
import { stagedResourceDir, standaloneResourceDir } from "./resources.ts"
import { createSourceFiles, isTestFile, resolveSourcePath } from "./source-files.ts"
import { fileTails } from "./specifiers.ts"
import { createStore, isSqliteBusy } from "./store.ts"
import type { FileRecord, IndexStore, StoredModule } from "./store.ts"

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
/**
 * What one transaction holds at most. A small change is one transaction, so that
 * a query sees all of it or none; a build is many, and searchable as it goes.
 */
const BATCH_FILES = 64
const BATCH_BYTES = 4 * 1024 * 1024
/**
 * A file last written this close to when it was indexed may have been written
 * again since with the same time on it, so its content is compared.
 */
const RACY_MS = 2_000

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
  onExtraction?: (event: ExtractionEvent) => void
  /** The store to write, when the caller already opened it (an in-memory index). */
  store?: IndexStore
  /** Waits between lease checks; tests shorten it. */
  leasePollMs?: number
  /** How the store opens (tests stand in a busy file); omitted: `createStore`. */
  openStore?: (dbPath: string) => IndexStore
}

/** Which files a sync looks at. */
export type WriterFiles =
  /** Find out what changed anywhere: a first build, or after changes nobody reported. */
  | "all"
  /** Only these root-relative paths, files or directories, there or gone. */
  | readonly string[]

export interface WriterSyncReport {
  /** Files written or dropped. */
  changed: number
  /** Whether this sync waited for another writer's lease first. */
  waitedForLease: boolean
  /**
   * Why some files could not be read although nothing is wrong with them (a
   * grammar that does not load). They keep what was indexed before and are tried
   * again by the next sync.
   */
  failure: string | null
  /** The covered directories this sync looked through. */
  directories: string[]
}

export interface IndexWriter {
  /** Bring the index up to date with `files`. */
  sync(files: WriterFiles): Promise<WriterSyncReport>
  dispose(): void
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

  let store: IndexStore | null = opts.store ?? null
  /** Which file `store` is open on: the path may come to name another one. */
  let storeIno: number | null = null
  let disposed = false
  let pool: ExtractionPool | null = null
  let workerFailed = false
  let serialTail: Promise<unknown> = Promise.resolve()
  let holdsLease = false
  let renewedAt = 0
  /** Files a sync could not read for a reason that is not theirs. */
  const retry = new Set<string>()

  function assertActive(): void {
    if (disposed) throw new Error("code index is closed")
  }

  /** The open store; `sync` opens it first (`openWhenFree`). */
  function openStore(): IndexStore {
    assertActive()
    if (!store) throw new Error("code graph writer store is not open")
    return store
  }

  /** The file at the index path, or null when there is none (or it is in memory). */
  function currentIno(): number | null {
    try {
      return opts.dbPath === ":memory:" ? null : fs.statSync(opts.dbPath).ino
    } catch {
      return null
    }
  }

  /**
   * Open the store, which may reset an old layout or a corrupt file.
   * Another process opening the same new file at the same moment can make
   * the open fail busy at once; that is a wait, never a reason to fail.
   */
  async function openWhenFree(): Promise<IndexStore> {
    // The cache directory may have been moved or deleted, and another writer may
    // have built a new index at its place: write that one, not the lost one.
    if (store && !opts.store && storeIno !== currentIno()) {
      try {
        store.close()
      } catch {
        /* the old file is gone */
      }
      store = null
      holdsLease = false
      fs.mkdirSync(path.dirname(opts.dbPath), { recursive: true })
    }
    for (let attempt = 1; ; attempt += 1) {
      assertActive()
      if (store) return store
      try {
        store = opts.openStore ? opts.openStore(opts.dbPath) : createStore({ dbPath: opts.dbPath })
        storeIno = currentIno()
        return store
      } catch (error) {
        if (!isSqliteBusy(error) || attempt >= OPEN_ATTEMPTS) throw error
      }
      await new Promise((resolve) => setTimeout(resolve, OPEN_RETRY_MS))
    }
  }

  function observeExtraction(event: ExtractionEvent): void {
    try {
      opts.onExtraction?.(event)
    } catch {
      /* Diagnostics cannot affect indexing. */
    }
  }

  async function extract(rel: string, source: string): Promise<ExtractedFile> {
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
      assertActive()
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

  // Set up by the first sync: opening an index does not read the repository.
  let canonicalRoot = ""
  let sourceFiles: ReturnType<typeof createSourceFiles>
  let resolver: ModuleResolver

  function prepareRoot(): void {
    if (canonicalRoot) return
    canonicalRoot = fs.realpathSync(root)
    sourceFiles = createSourceFiles(canonicalRoot)
    resolver = createModuleResolver({
      root: canonicalRoot,
      files: () =>
        openStore()
          .allFiles()
          .map((file) => file.path),
    })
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

  /** What to write for one file, once everything about it has been read. */
  interface Prepared {
    bytes: number
    /** Null when there is nothing to write. Returns whether a query can tell. */
    commit: (() => boolean) | null
    failure?: string
  }

  const NOTHING: Prepared = { bytes: 0, commit: null }

  /** What the file system says about a file is what the index has already read. */
  function isUnchanged(file: FileRecord, stat: fs.Stats): boolean {
    if (file.content_hash === null && file.skipped === null) return false
    if (file.content_hash === "") return false
    const modified = Math.floor(stat.mtimeMs)
    return (
      file.size === stat.size &&
      file.modified_at === modified &&
      modified < (file.indexed_at ?? 0) - RACY_MS
    )
  }

  /** Those of `paths`, all covered, whose size or times are not as indexed. */
  async function changedByTimes(paths: readonly string[]): Promise<string[]> {
    const records = new Map(
      openStore()
        .allFiles()
        .map((file) => [file.path, file])
    )
    const changed: string[] = []
    for (let at = 0; at < paths.length; at += 1) {
      const rel = paths[at]!
      const known = records.get(rel)
      try {
        if (!known || !isUnchanged(known, fs.statSync(path.join(canonicalRoot, rel))))
          changed.push(rel)
      } catch {
        changed.push(rel)
      }
      if (at % 500 === 499) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        assertActive()
      }
    }
    return changed
  }

  async function prepareFile(rel: string, isCovered: boolean): Promise<Prepared> {
    const known = openStore().fileByPath(rel)
    const drop: Prepared = known
      ? { bytes: 0, commit: () => (openStore().removeFile(known.id), true) }
      : NOTHING
    const abs = isCovered ? resolveSourcePath(canonicalRoot, rel) : null
    if (!abs) return drop
    let stat: fs.Stats
    try {
      stat = await fsp.stat(abs)
    } catch {
      return drop
    }
    const times = { size: stat.size, modified_at: Math.floor(stat.mtimeMs), indexed_at: now() }
    const skip = (reason: "too-large" | "unreadable"): Prepared => ({
      bytes: 0,
      commit: () => {
        openStore().skipFile(register(rel), reason, times)
        return known?.skipped !== reason
      },
    })
    if (stat.size > MAX_FILE_BYTES) return skip("too-large")
    let read: Awaited<ReturnType<typeof hashFile>>
    try {
      read = await hashFile(abs)
    } catch {
      return fs.existsSync(abs) ? skip("unreadable") : drop
    }
    assertActive()
    if (read.size > MAX_FILE_BYTES) return skip("too-large")
    if (known?.content_hash === read.hash)
      return { bytes: 0, commit: () => (openStore().touchFile(known.id, times), false) }
    const source = new TextDecoder().decode(read.buf)
    let extracted: ExtractedFile
    try {
      extracted = await extract(rel, source)
    } catch (error) {
      assertActive()
      const failure = error instanceof Error ? error.message : String(error)
      // Not this file's fault: what is indexed of it stays, and it is tried again.
      if (error instanceof ParserUnavailableError) return { ...NOTHING, failure }
      extracted = {
        language: languageFor(rel),
        nodes: [fileNode(rel, path.posix.basename(rel), lineCount(source))],
        modules: [],
        relations: [],
        links: [],
        errors: [`could not be read: ${failure}`],
      }
    }
    const targets = extracted.modules.map((specifier) => ({
      specifier,
      target: resolver.resolve(rel, specifier),
    }))
    return {
      bytes: read.size,
      commit: () => {
        openStore().putFile(
          register(rel),
          { content_hash: read.hash, ...times, size: read.size },
          extracted,
          targets.map(({ specifier, target }) => ({ specifier, ...placeOf(target) }))
        )
        return true
      },
    }
  }

  /** The file's id, which it gets when it is first heard of. */
  function register(rel: string): number {
    const known = openStore().fileByPath(rel)
    return known?.id ?? openStore().addFile(rel, languageFor(rel)!, isTestFile(rel))
  }

  /** A resolved specifier as the index stores it; a file it does not cover is missing from it. */
  function placeOf(
    target: ReturnType<ModuleResolver["resolve"]>
  ): Pick<StoredModule, "state" | "target"> {
    if (target.state !== "file") return { state: target.state, target: null }
    const file = openStore().fileByPath(target.path)
    return file ? { state: "file", target: file.id } : { state: "missing", target: null }
  }

  interface Outcome {
    changed: number
    failure: string | null
    directories: string[]
  }

  async function indexFiles(
    paths: readonly string[],
    isCovered: (rel: string) => boolean,
    outcome: Outcome
  ): Promise<void> {
    let batch: (() => boolean)[] = []
    let bytes = 0
    const flush = () => {
      if (batch.length === 0) return
      const commits = batch
      batch = []
      bytes = 0
      renewLease()
      openStore().write(() => {
        let visible = false
        for (const commit of commits)
          if (commit()) {
            visible = true
            outcome.changed += 1
          }
        return visible
      })
    }
    const width = workersEnabled && !workerFailed ? 2 : 1
    for (let at = 0; at < paths.length; at += width) {
      assertActive()
      const group = paths.slice(at, at + width)
      const prepared = await Promise.all(group.map((rel) => prepareFile(rel, isCovered(rel))))
      assertActive()
      // Committed in path order, whichever extraction finished first.
      prepared.forEach((file, index) => {
        const rel = group[index]!
        if (file.failure === undefined) retry.delete(rel)
        else {
          retry.add(rel)
          outcome.failure ??= file.failure
        }
        if (!file.commit) return
        batch.push(file.commit)
        bytes += file.bytes
      })
      if (batch.length >= BATCH_FILES || bytes >= BATCH_BYTES) {
        flush()
        // Let a dispose or a thread message in between two batches.
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }
    flush()
  }

  /**
   * Look `modules` up again and record where they lead now. Resolves to the
   * files to read again: what a file takes from a package is not kept, so when an
   * import turns out to mean a file after all, that part is missing.
   */
  function relink(modules: readonly StoredModule[]): string[] {
    const moved: { module: StoredModule; to: Pick<StoredModule, "state" | "target"> }[] = []
    const reread = new Set<number>()
    const seen = new Set<number>()
    for (const request of modules) {
      if (seen.has(request.id)) continue
      seen.add(request.id)
      const file = openStore().file(request.file)
      if (!file) continue
      const to = placeOf(resolver.resolve(file.path, request.specifier))
      if (to.state === request.state && to.target === request.target) continue
      moved.push({ module: request, to })
      if ((to.state === "outside") !== (request.state === "outside")) reread.add(request.file)
    }
    if (moved.length === 0) return []
    renewLease()
    openStore().write(() => {
      for (const { module: request, to } of moved)
        openStore().setModule(request.id, to.state, to.target)
      for (const id of reread) openStore().expireFile(id)
      return true
    })
    return [...reread].map((id) => openStore().file(id)!.path)
  }

  /** The files that decide how imports resolve, by content. */
  async function readConfigs(paths: readonly string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const rel of paths) {
      try {
        out[rel] = (await hashFile(path.join(canonicalRoot, rel))).hash
      } catch {
        // Gone again.
      }
    }
    return out
  }

  /** What a set of reported paths comes to: files to look at, and what else to redo. */
  function expand(
    paths: readonly string[],
    known: Readonly<Record<string, string>>
  ): { files: string[]; configs: string[]; directories: string[] } | "all" {
    const files = new Set<string>()
    const configs = new Set<string>()
    const directories: string[] = []
    for (const reported of paths) {
      const rel = path.posix.normalize(reported).replace(/\/$/, "")
      const kind = sourceFiles.classify(rel)
      if (kind === "rules") return "all"
      if (kind === "config") configs.add(rel)
      if (kind === "directory") {
        const below = sourceFiles.list(rel)
        for (const file of below.sources) files.add(file)
        for (const config of below.configs) configs.add(config)
        directories.push(...below.directories)
      }
      if (kind === "source") files.add(rel)
      // Whatever was indexed at or below this path may be gone.
      for (const file of openStore().listFiles({ under: rel, limit: Number.MAX_SAFE_INTEGER }))
        files.add(file.path)
      for (const config of Object.keys(known))
        if (config === rel || config.startsWith(`${rel}/`)) configs.add(config)
      // A removed ignore file is reported by a name that is no longer there.
      if (path.posix.basename(rel) === ".gitignore") return "all"
    }
    return { files: [...files].sort(), configs: [...configs].sort(), directories }
  }

  async function update(files: WriterFiles): Promise<Outcome> {
    const outcome: Outcome = { changed: 0, failure: null, directories: [] }
    const current = openStore()
    const known = JSON.parse(current.fact("config") ?? "{}") as Record<string, string>
    const requested = files === "all" ? "all" : expand([...files, ...retry], known)

    let look: string[]
    let configs: Record<string, string>
    let isCovered: (rel: string) => boolean
    if (requested === "all") {
      sourceFiles.refresh()
      const onDisk = sourceFiles.list()
      const covered = new Set(onDisk.sources)
      isCovered = (rel) => covered.has(rel)
      look = [
        ...current
          .allFiles()
          .map((file) => file.path)
          .filter((rel) => !covered.has(rel)),
        ...onDisk.sources,
      ]
      configs = await readConfigs(onDisk.configs)
      // Installing packages links those of a workspace, and changes nothing else.
      const installed = fs.statSync(path.join(canonicalRoot, "node_modules"), {
        throwIfNoEntry: false,
      })
      if (installed) configs["node_modules"] = String(Math.floor(installed.mtimeMs))
      outcome.directories = onDisk.directories
    } else {
      look = requested.files
      outcome.directories = requested.directories
      const covered = new Set(look.filter((rel) => sourceFiles.classify(rel) === "source"))
      isCovered = (rel) => covered.has(rel)
      configs = { ...known }
      for (const rel of requested.configs) delete configs[rel]
      Object.assign(configs, await readConfigs(requested.configs))
    }
    assertActive()

    const added = look.filter((rel) => isCovered(rel) && !current.fileByPath(rel))
    const removed = look.filter((rel) => !isCovered(rel))
    const isMoved = added.length > 0 || removed.length > 0
    const configText = JSON.stringify(configs, Object.keys(configs).sort())
    const isConfigured = configText !== JSON.stringify(known, Object.keys(known).sort())
    if (isMoved || isConfigured) resolver.refresh()

    const isFirst = current.fileCounts().indexed === 0 && added.length > 0
    if (added.length > 0 || isFirst || isConfigured) {
      renewLease()
      // Known from the start: imports of a file not read yet find it, and a
      // query can say how much is still to come.
      current.write(() => {
        if (isFirst) current.setFact("building", "1")
        for (const rel of added) register(rel)
        if (isConfigured) current.setFact("config", configText)
        return added.length > 0
      })
    }

    // Importers of a file that goes away look for another one.
    const unresolved: StoredModule[] = removed.flatMap((rel) =>
      current.modulesMeaning(current.fileByPath(rel)!.id)
    )
    // A path somebody named is read whatever its times say: they can be set back.
    const toRead = requested === "all" ? await changedByTimes(look.filter(isCovered)) : null
    await indexFiles(toRead ? [...removed, ...toRead] : look, isCovered, outcome)

    if (isConfigured && !isFirst) unresolved.push(...current.allModules())
    else if (!isFirst)
      for (const rel of added) {
        const { nearest, farther } = fileTails(rel)
        unresolved.push(...current.modulesWithTail(nearest, false))
        unresolved.push(...current.modulesWithTail(farther, true))
      }
    if (unresolved.length > 0) {
      const reread = relink(unresolved.map((module) => current.module(module.id) ?? module))
      if (reread.length > 0) await indexFiles(reread, () => true, outcome)
    }
    if (current.fact("building") !== null && files === "all")
      current.write(() => (current.setFact("building", null), true))
    return outcome
  }

  async function sync(files: WriterFiles): Promise<WriterSyncReport> {
    assertActive()
    const waitedForLease = await takeLease()
    try {
      prepareRoot()
      // An index that was never finished has to be built first, whatever changed.
      const current = openStore()
      const isBuilt = current.fact("building") === null && current.fileCounts().indexed > 0
      const outcome = await update(isBuilt ? files : "all")
      return { ...outcome, waitedForLease }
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
      retry.clear()
    },
  }
}
