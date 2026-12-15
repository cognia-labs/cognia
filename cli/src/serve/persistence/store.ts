/**
 * The seam between Dexie and a {@link HeadlessDurabilityBackend}.
 *
 * Boot order matters and is not negotiable:
 *
 *   1. install capture middleware (BEFORE Dexie opens — the DBCore stack is
 *      generated at open time, so a later `use()` is inert)
 *   2. open the backend and materialise its state
 *   3. restore that state into Dexie **with capture suppressed**
 *   4. from here on, every committed transaction is written synchronously
 *
 * Upkeep runs off a commit counter, never on a timer: a brain that is idle has
 * nothing to maintain, and one that is hot should be maintained on write volume
 * rather than wall clock.
 */
import { BinaryPrefetcher, type BinaryPrefetcherOptions } from "./binary-prefetch"
import { canonicalJson, decodeKey, encodeKey } from "./canonical"
import {
  SNAPSHOT_DERIVED_TABLES,
  snapshotRowsForTable,
  prepareRestoredSessionLists,
} from "../../db/snapshot"
import {
  installTransactionCapture,
  type CaptureDexieLike,
  type CaptureHandle,
  type DrainGate,
} from "./capture"
import { durabilityRoot, resolveBackend, type ResolvedBackend } from "./backend"
import { decodeDurableValue, encodeDurableValue } from "./value-codec"
import type {
  DurabilityCommit,
  DurabilityMutation,
  DurabilitySchema,
  DurabilityState,
  HeadlessDurabilityBackend,
} from "./types"

/** Dexie `Table` surface the store needs. */
export interface DurabilityTableLike {
  name: string
  schema?: { primKey?: { keyPath?: string | string[] | null; auto?: boolean } }
  toArray(): Promise<unknown[]>
  clear(): Promise<unknown>
  bulkPut(rows: unknown[], keys?: unknown[]): Promise<unknown>
  toCollection?(): { primaryKeys(): Promise<unknown[]> }
}

/** Dexie `Dexie` surface the store needs. */
export interface DurabilityDbLike extends CaptureDexieLike {
  name?: string
  verno: number
  tables: DurabilityTableLike[]
  open?(): Promise<unknown>
  /** Dexie exposes this; used to refuse a too-late middleware install. */
  isOpen?(): boolean
}

export interface DurabilitySourceLike {
  name: string
  db: DurabilityDbLike
  excludeTables?: readonly string[]
}

export interface DurabilityStoreOptions {
  home: string
  accountId: string
  /** Opened lazily so the capture middleware installs before Dexie opens. */
  getSources: () => Promise<readonly DurabilitySourceLike[]>
  /** Await Dexie readiness (seeding) between middleware install and restore. */
  whenReady?: () => Promise<void>
  /**
   * Re-declare schema the databases only gain at runtime (plugin tables)
   * before the persisted state is restored, given the version each database
   * was persisted at. A built-in plugin's tables lift the account database
   * above its code version once they exist, and restoring that state
   * into the code version alone is refused as a schema mismatch.
   */
  prepareDynamicSchema?: (
    sources: readonly DurabilitySourceLike[],
    persistedVersions: Readonly<Record<string, number>>,
    /** The tables each database was persisted with (see `prepareBuiltinPluginSchema`). */
    persistedTables?: Readonly<Record<string, readonly string[]>>
  ) => Promise<void>
  /** Commits between automatic compactions. 0 disables auto-compaction. */
  compactEveryCommits?: number
  /** Injected clock (tests). */
  now?: () => number
  /** Side-file worker pool tuning (tests model a slow disk with `fsyncDelayMs`). */
  binaryPrefetch?: BinaryPrefetcherOptions
}

export interface DurabilityStore {
  backend: HeadlessDurabilityBackend
  sources: readonly DurabilitySourceLike[]
  /** Highest durably recorded sequence. */
  sequence(): number
  /** Commits recorded since the store opened. */
  commitCount(): number
  /** Rewrite the store from its durable state and re-pin the live schemas. */
  compact(): Promise<void>
  /** Materialise the live Dexie content in backend form (parity/tooling). */
  readLiveState(): Promise<DurabilityState>
  close(): Promise<void>
}

function includedTables(source: DurabilitySourceLike): DurabilityTableLike[] {
  const excluded = new Set([...SNAPSHOT_DERIVED_TABLES, ...(source.excludeTables ?? [])])
  return source.db.tables.filter((table) => !excluded.has(table.name))
}

type PinnedSchemas = Record<string, { schema: DurabilitySchema }>

/** The periodic drift check needs only metadata. Never pin a snapshot's rows. */
function pinSchemas(state: DurabilityState): PinnedSchemas {
  return Object.fromEntries(
    Object.entries(state.dbs).map(([name, { schema }]) => [name, { schema }])
  )
}

/** Whether any live source's version or table set differs from `dbs`' schemas. */
function schemaDrifted(sources: readonly DurabilitySourceLike[], dbs: PinnedSchemas): boolean {
  return sources.some((source) => {
    const persisted = dbs[source.name]?.schema
    const tables = includedTables(source)
      .map((table) => table.name)
      .sort()
    return (
      persisted?.version !== source.db.verno ||
      JSON.stringify(persisted.tables) !== JSON.stringify(tables)
    )
  })
}

function keyPathOf(table: DurabilityTableLike): string | string[] | null {
  return table.schema?.primKey?.keyPath ?? null
}

function extractByKeyPath(value: unknown, keyPath: string | string[]): unknown {
  if (Array.isArray(keyPath)) return keyPath.map((part) => extractByKeyPath(value, part))
  let cursor: unknown = value
  for (const segment of keyPath.split(".")) {
    if (cursor === null || typeof cursor !== "object") return undefined
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor
}

/**
 * Dump one table into `{ encodedKey: row }`, handling outbound-key tables.
 * Rows come back in value-codec-1 form, the form every backend persists.
 */
export async function readTableRows(
  table: DurabilityTableLike,
  encode: (value: unknown) => unknown = (value) => encodeDurableValue(value),
  /** Runs on the rows before any is encoded (binary prefetch, so the encode never blocks). */
  prepare?: (rows: readonly unknown[]) => Promise<void>
): Promise<Record<string, unknown>> {
  const rows = snapshotRowsForTable(table.name, await table.toArray())
  await prepare?.(rows)
  const keyPath = keyPathOf(table)
  const out: Record<string, unknown> = {}
  if (keyPath) {
    for (const row of rows) {
      const key = extractByKeyPath(row, keyPath)
      if (key === undefined) continue
      out[encodeKey(key)] = encode(row)
    }
    return out
  }
  const keys = (await table.toCollection?.().primaryKeys()) ?? []
  for (let index = 0; index < rows.length; index += 1) {
    const key = keys[index]
    if (key === undefined) continue
    out[encodeKey(key)] = encode(rows[index])
  }
  return out
}

/** Materialise every included table of every source. */
export async function readSourcesState(
  sources: readonly DurabilitySourceLike[],
  sequence: number,
  /** The durability root whose side-file store binary values go to. */
  root?: string,
  /**
   * Writes the side files off the event loop first (`binary-prefetch.ts`);
   * without it the encode reads Blobs and writes side files synchronously.
   */
  prefetcher?: BinaryPrefetcher
): Promise<DurabilityState> {
  const state: DurabilityState = { sequence, dbs: {} }
  try {
    for (const source of sources) {
      const tables = includedTables(source)
      const rows: Record<string, Record<string, unknown>> = {}
      for (const table of tables) {
        // Retain these files until the caller publishes the complete state.
        const scope = state
        rows[table.name] = await readTableRows(
          table,
          (value) =>
            encodeDurableValue(value, root, prefetcher ? { prefetcher, scope } : undefined),
          prefetcher ? (values) => prefetcher.settle(values, scope) : undefined
        )
      }
      state.dbs[source.name] = {
        schema: { version: source.db.verno, tables: tables.map((t) => t.name).sort() },
        rows,
      }
    }
    return state
  } catch (error) {
    prefetcher?.release(state)
    throw error
  }
}

const RESTORE_BATCH_SIZE = 512

function* materializedRows(state: DurabilityState): Iterable<DurabilityMutation> {
  for (const [database, entry] of Object.entries(state.dbs)) {
    for (const [table, rows] of Object.entries(entry.rows)) {
      for (const key of Object.keys(rows)) yield { database, table, key, value: rows[key] }
    }
  }
}

async function restoreBatch(
  table: DurabilityTableLike,
  batch: DurabilityMutation[],
  root?: string
) {
  const keyPath = keyPathOf(table)
  // IndexedDB may have generated an inline key after capture cloned the
  // value. Preserve the durable key even across gaps left by deletions.
  const auto = typeof keyPath === "string" && table.schema?.primKey?.auto
  const dexie = auto ? (await import("dexie")).default : undefined
  const values = batch.map((row) => {
    const value = decodeDurableValue(row.value, root)
    if (dexie && keyPath) dexie.setByKeyPath(value as object, keyPath, decodeKey(row.key))
    return value
  })
  if (keyPath) await table.bulkPut(values)
  else
    await table.bulkPut(
      values,
      batch.map((row) => decodeKey(row.key))
    )
}

/** Overlay persisted rows onto the (already open, already seeded) databases. */
export async function restoreState(
  sources: readonly DurabilitySourceLike[],
  state: DurabilityState,
  /** The durability root whose side-file store `fileRef` values come from. */
  root?: string,
  rows: Iterable<DurabilityMutation> = materializedRows(state)
): Promise<void> {
  const databases = new Map<string, Map<string, DurabilityTableLike>>()
  for (const source of sources) {
    const entry = state.dbs[source.name]
    if (!entry) continue
    // Same rule as `lib/db/storage-layout.ts` and the snapshot store: a LOWER
    // persisted version is an ordinary forward move (the newer declaration
    // only adds stores, a dropped store's rows are not restored, and rows go
    // back through the table middleware). Only state written by a newer
    // build is unsafe. Refusing every difference stranded each person
    // partition and the operator brain after any additive schema bump.
    if (entry.schema.version > source.db.verno) {
      const { DurabilityFault } = await import("./types")
      throw new DurabilityFault(
        "schema-mismatch",
        `persisted schema version ${entry.schema.version} is newer than database ${source.name} version ${source.db.verno}`
      )
    }
    const tables = new Map<string, DurabilityTableLike>()
    databases.set(source.name, tables)
    for (const table of includedTables(source)) {
      if (!entry.rows[table.name]) continue
      await table.clear()
      tables.set(table.name, table)
    }
  }

  let active: DurabilityTableLike | undefined
  let batch: DurabilityMutation[] = []
  for (const row of rows) {
    const table = databases.get(row.database)?.get(row.table)
    if (!table || (row.table === "storageLayout" && row.key === encodeKey("session-list-v241")))
      continue
    if (active && (active !== table || batch.length === RESTORE_BATCH_SIZE)) {
      await restoreBatch(active, batch, root)
      batch = []
    }
    active = table
    batch.push(row)
  }
  if (active) await restoreBatch(active, batch, root)
}

/** Restored from state an older build wrote (a forward move). */
function isForwardMove(source: DurabilitySourceLike, previous: number | undefined): boolean {
  return previous !== undefined && previous < source.db.verno
}

/**
 * Open the durability store for one account.
 *
 * The returned handle owns the backend; `close()` compacts nothing and simply
 * releases handles; every commit is already durable.
 */
/** Unfinished side-file KiB a held transaction drains to (half of it) before its commit runs. */
const DRAIN_WINDOW_KIB = 16 * 1024

export async function openDurabilityStore(opts: DurabilityStoreOptions): Promise<DurabilityStore> {
  const now = opts.now ?? Date.now
  const compactEvery = opts.compactEveryCommits ?? 2_000
  const root = durabilityRoot(opts.home, opts.accountId)

  let backendRef: HeadlessDurabilityBackend | null = null
  let sequence = 0
  let commits = 0
  let sinceCompaction = 0
  const captures: CaptureHandle[] = []

  const prefetcher = new BinaryPrefetcher(root, opts.binaryPrefetch)

  let compacting: Promise<void> | null = null
  let compactionTail: DurabilityCommit[] | null = null
  /** The schemas the backend was last pinned to: by the open, or by a full compaction. */
  let pinned: PinnedSchemas | null = null
  let closing: Promise<void> | null = null

  /**
   * Start a mutation's side files while its transaction is still running, so
   * the commit (on `complete`, synchronous) only waits for what is unfinished.
   * Best effort: a value this misses is encoded the slow way at commit.
   */
  function onRecord(mutation: DurabilityMutation, trans: object): void {
    if (mutation.value === null || !backendRef) return
    if (
      SNAPSHOT_DERIVED_TABLES.includes(mutation.table) ||
      (mutation.table === "storageLayout" && mutation.key === encodeKey("session-list-v241"))
    )
      return
    try {
      prefetcher.prefetch(mutation.value, mutation, trans)
    } catch {
      // Falls back to the commit-time encode, which surfaces a real failure.
    }
  }

  /**
   * Hold a writing transaction open while more than a window of ITS side files
   * is unfinished (by count, or by size for a few large files), until it is
   * back to about one round of the pool: the in-memory IndexedDB finishes a
   * transaction long before its files are on disk, and the commit
   * (synchronous, on `complete`) would wait for all of them on the event loop.
   * Held this way, it waits for at most the window. Transactions without
   * pending side files are never held.
   */
  const drainJobs = prefetcher.parallelism * 2
  function drain(trans: object): DrainGate | undefined {
    const backlog = prefetcher.groupBacklog(trans)
    if (backlog.jobs <= drainJobs && backlog.kib <= DRAIN_WINDOW_KIB) return undefined
    return {
      released: () => {
        const now = prefetcher.groupBacklog(trans)
        return now.jobs <= prefetcher.parallelism && now.kib <= DRAIN_WINDOW_KIB / 2
      },
      progress: () => prefetcher.groupBacklog(trans).jobs,
      // Up to 2 ms per read, woken as soon as a worker finishes a job: the hold
      // costs next to no CPU instead of spinning through no-op reads.
      pause: () => prefetcher.pauseFor(trans, prefetcher.groupBacklog(trans).jobs, 2),
    }
  }

  function onCommit(mutations: DurabilityMutation[]): void {
    const scopes = mutations
    mutations = mutations.filter(
      (mutation) =>
        !SNAPSHOT_DERIVED_TABLES.includes(mutation.table) &&
        !(mutation.table === "storageLayout" && mutation.key === encodeKey("session-list-v241"))
    )
    if (mutations.length === 0) return
    const backend = backendRef
    if (!backend) return
    // Encode at the boundary, synchronously: the backends store JSON, and a
    // Blob or typed array handed to them raw would persist as `{}` or as its
    // indices. A value that cannot be encoded throws here, which the capture
    // contract turns into a brain that stops instead of one that serves on.
    // `mutation` is the object `onRecord` prefetched under: its jobs, and no
    // other write's, hold the bytes this write recorded.
    mutations = mutations.map((mutation) =>
      mutation.value === null
        ? mutation
        : {
            ...mutation,
            value: encodeDurableValue(mutation.value, root, { prefetcher, scope: mutation }),
          }
    )
    sequence += 1
    const commit = { sequence, committedAt: now(), mutations }
    backend.commitSync(commit)
    for (const scope of scopes) prefetcher.release(scope)
    // Match the bytes already committed, rather than retaining mutable Dexie
    // values while the authoritative snapshot's promise settles.
    compactionTail?.push(JSON.parse(canonicalJson(commit)) as DurabilityCommit)
    commits += 1
    sinceCompaction += 1
    // Upkeep is off the commit path on purpose: the transaction is already
    // durable, so a failure here is not data loss and is kept out of the event
    // listener. It is still reported: an upkeep that keeps failing (a WAL
    // checkpoint, say) lets the files grow unseen.
    if (compactEvery > 0 && sinceCompaction >= compactEvery && !compacting && !closing) {
      void periodicCompaction().catch((error: unknown) => {
        console.warn(
          `[durability] periodic upkeep failed; every commit is still durable: ${error instanceof Error ? error.message : String(error)}`
        )
      })
    }
  }

  const sources = await opts.getSources()
  for (const source of sources) {
    // Dexie generates its DBCore stack at open time, so a `use()` after open is
    // inert — the brain would run with a store that records nothing and no
    // symptom until a crash. Refuse instead.
    if (source.db.isOpen?.()) {
      const { DurabilityFault } = await import("./types")
      throw new DurabilityFault(
        "store-corrupt",
        `database ${source.name} was already open when durability capture was installed; ` +
          "the capture middleware must be installed before Dexie opens"
      )
    }
    captures.push(
      installTransactionCapture(source.db, {
        database: source.name,
        excludeTables: [...SNAPSHOT_DERIVED_TABLES, ...(source.excludeTables ?? [])],
        onRecord,
        onCommit,
        onSettled: (trans) => prefetcher.releaseGroup(trans),
        drain,
      })
    )
  }

  await opts.whenReady?.()
  for (const source of sources) await source.db.open?.()

  // Seed an empty store from whatever the freshly-opened (seeded) databases
  // hold, so a first boot's commits land on a pinned schema.
  const seed = await readSourcesState(sources, 0, root, prefetcher)
  let resolved: ResolvedBackend
  try {
    resolved = await resolveBackend({ root, seed, streamRows: true })
  } finally {
    prefetcher.release(seed)
  }
  const backend = resolved.backend
  backendRef = backend
  sequence = backend.lastSequence()
  // Keep the restored snapshot scoped to boot, outside the handle's closures.
  async function restore({ state: snapshot, rows }: ResolvedBackend): Promise<void> {
    await withAllSuppressed(captures, async () => {
      if (opts.prepareDynamicSchema) {
        await opts.prepareDynamicSchema(
          sources,
          Object.fromEntries(
            Object.entries(snapshot.dbs).map(([name, entry]) => [name, entry.schema.version])
          ),
          Object.fromEntries(
            Object.entries(snapshot.dbs).map(([name, entry]) => [name, entry.schema.tables])
          )
        )
      }
      await restoreState(sources, snapshot, root, rows)
      await prepareRestoredSessionLists(sources)
      // Pin a forward move once; future boots need not reinterpret an older
      // persisted version. Restore/rebuild remains capture-suppressed.
      pinned = pinSchemas(snapshot)
      if (
        sources.some((source) => isForwardMove(source, snapshot.dbs[source.name]?.schema.version))
      ) {
        const state = await readSourcesState(sources, sequence, root, prefetcher)
        try {
          await backend.compact(state)
        } finally {
          prefetcher.release(state)
        }
        pinned = pinSchemas(state)
      }
    })
  }
  try {
    await restore(resolved)
  } catch (error) {
    backendRef = null
    try {
      await backend.close()
    } finally {
      await prefetcher.close()
    }
    throw error
  }

  function compact(): Promise<void> {
    if (compacting) return compacting
    const backend = backendRef
    if (!backend || closing) return Promise.resolve()
    compacting = (async () => {
      compactionTail = []
      // Independently reading live Dexie tables can straddle transactions and
      // overwrite commits made after the first table was read. Fold only the
      // durable snapshot and any commits made while load() was resolving.
      // This avoids retrying (and starving) compaction under continuous writes.
      let checkpoint = await backend.load()
      const schemaChanged = schemaDrifted(sources, checkpoint.dbs)
      // Runtime plugin registration can add tables after the backend opened.
      // Keep the previous schema-repinning behavior for that exceptional path;
      // replaying the captured tail also makes these live reads consistent.
      if (schemaChanged)
        checkpoint = await readSourcesState(sources, checkpoint.sequence, root, prefetcher)
      applyCommits(
        checkpoint,
        compactionTail.filter((commit) => commit.sequence > checkpoint.sequence)
      )
      compactionTail = null
      try {
        await backend.compact(checkpoint)
      } finally {
        prefetcher.release(checkpoint)
      }
      pinned = pinSchemas(checkpoint)
      sinceCompaction = sequence - checkpoint.sequence
    })().finally(() => {
      compactionTail = null
      compacting = null
    })
    return compacting
  }

  /**
   * The commit-count upkeep. The backend only does its
   * own cheap maintenance while its schema still matches the live one: the
   * full compaction loads, rewrites and verifies every row synchronously on
   * the brain's event loop, which stalls the brain in proportion to its data.
   */
  async function periodicCompaction(): Promise<void> {
    const backend = backendRef
    if (!backend || !pinned || schemaDrifted(sources, pinned)) return compact()
    try {
      backend.maintain()
    } finally {
      // A failed upkeep waits for the next interval rather than every commit.
      sinceCompaction = 0
    }
  }

  function close(): Promise<void> {
    if (closing) return closing
    closing = (async () => {
      // Compaction failures are reported to explicit callers; they must not
      // prevent shutdown from releasing the still-durable backend.
      if (compacting) await compacting.catch(() => {})
      await backend.close()
      backendRef = null
      await prefetcher.close()
    })()
    return closing
  }

  return {
    backend,
    sources,
    sequence: () => sequence,
    commitCount: () => commits,
    compact,
    readLiveState: async () => {
      const state = await readSourcesState(sources, sequence, root, prefetcher)
      prefetcher.release(state)
      return state
    },
    close,
  }
}

/** Fold commits onto a state, in place. */
function applyCommits(state: DurabilityState, commits: readonly DurabilityCommit[]): void {
  for (const commit of commits) {
    for (const mutation of commit.mutations) {
      const db = state.dbs[mutation.database]
      if (!db) continue
      // A table added after the state was read (a plugin's runtime table, one
      // a schema upgrade created) joins the state with its first commit.
      let table = db.rows[mutation.table]
      if (!table) {
        table = db.rows[mutation.table] = {}
        if (!db.schema.tables.includes(mutation.table))
          db.schema.tables = [...db.schema.tables, mutation.table].sort()
      }
      if (mutation.value === null) delete table[mutation.key]
      else table[mutation.key] = mutation.value
    }
    state.sequence = commit.sequence
  }
}

async function withAllSuppressed(
  captures: readonly CaptureHandle[],
  fn: () => Promise<void>
): Promise<void> {
  if (captures.length === 0) {
    await fn()
    return
  }
  const [head, ...rest] = captures
  await head.suppress(() => withAllSuppressed(rest, fn))
}
