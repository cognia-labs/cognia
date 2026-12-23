/**
 * Garbage collection of the `<root>/binary/<sha256>` side files.
 *
 * Every database in `<root>/sqlite` shares them, the ones nobody opened since
 * the last restart included, so a file may go only when no row of any store
 * file refers to it. Reading those rows can take far longer than a commit may,
 * so the sweep stops every few milliseconds: `collect` runs it to the end,
 * `schedule` gives each part a task of its own.
 *
 * Rows change between two parts. No transaction has staged files when a sweep
 * begins, so a reference it misses was staged later, and staging restarts the
 * grace period of the file (see `retainBinaryAsync`). Everything else that
 * could make a removal wrong is checked again in the task that removes.
 */
import fs from "node:fs"
import path from "node:path"
import type { DatabaseSync, StatementSync } from "node:sqlite"

import { binaryDir, isBinaryAged, isCollectableBinary, removeBinaries } from "./binary-store"
import { queueTask } from "./scheduling"
import { openReadOnlySqlite, SQLITE_IDB_SCHEMA_FORMAT } from "./sqlite-file"
import { collectBinaryRefsFromValue, VALUE_CODEC_ENVELOPE } from "./value-codec"

/** How long one part of a scheduled sweep may keep the event loop. */
const SLICE_MS = 4
/** A scheduled sweep waits this long, this often, for readers and writers to finish. */
const BUSY_RETRY_MS = 50
const BUSY_RETRIES = 20

/** Why the sweep gave control back: its slice is over, or removal has to wait. */
type Pause = "slice" | "busy"

/** A row that referred to the side file when it was last looked at. */
interface Witness {
  storeFile: string
  rowId: number
}

export interface BinaryCollectorOptions {
  /** Directory holding `binary/` and `sqlite/`. */
  root: string
  /**
   * False while a reader may still decode rows of an earlier commit, a
   * transaction has staged files its row does not refer to yet, or this
   * process does not own the store.
   */
  mayRemove: () => boolean
}

interface OpenStore {
  db: DatabaseSync
  row: StatementSync
}

export class BinaryCollector {
  private readonly root: string
  private readonly sqliteDir: string
  private readonly mayRemove: () => boolean
  /** Lets a sweep confirm a referenced file with one lookup instead of reading every row. */
  private readonly witnesses = new Map<string, Witness>()
  private running: Generator<Pause, string[], void> | null = null

  constructor(opts: BinaryCollectorOptions) {
    this.root = path.resolve(opts.root)
    this.sqliteDir = path.join(this.root, "sqlite")
    this.mayRemove = opts.mayRemove
  }

  /** Sweep now, on behalf of the store in `storeFile`. Removes nothing when it would have to wait. */
  collect(storeFile: string): string[] {
    const sweep = this.sweep(path.resolve(storeFile))
    for (;;) {
      const step = sweep.next()
      if (step.done) return step.value
      if (step.value === "busy") {
        sweep.return([])
        return []
      }
    }
  }

  /** Sweep in the background; joins a sweep that is already under way. */
  schedule(storeFile: string): void {
    if (this.running) return
    const sweep = this.sweep(path.resolve(storeFile))
    this.running = sweep
    const advance = (): void => {
      if (this.running !== sweep) return
      const step = sweep.next()
      if (step.done) {
        this.running = null
      } else if (step.value === "busy") {
        setTimeout(advance, BUSY_RETRY_MS).unref?.()
      } else {
        queueTask(advance)
      }
    }
    queueTask(advance)
  }

  /** Abandon a scheduled sweep and close the store files it holds open. */
  cancel(): void {
    const sweep = this.running
    this.running = null
    sweep?.return([])
  }

  private *sweep(storeFile: string): Generator<Pause, string[], void> {
    const stores = new Map<string, OpenStore>()
    try {
      if (!(yield* this.waitUntilIdle())) return []
      const startedAt = Date.now()
      const aged = yield* this.findAged(startedAt)
      if (aged.size === 0) return []
      const storeFiles = this.listStoreFiles(storeFile)
      if (!storeFiles) return []

      // Staging files are never referred to; age alone decides about them.
      const unproven = new Set([...aged].filter((name) => !name.startsWith(".")))
      yield* this.checkWitnesses(unproven, storeFiles, stores)
      yield* this.findReferences(unproven, storeFiles, stores)

      const garbage = [...aged].filter((name) => name.startsWith(".") || unproven.has(name))
      if (garbage.length === 0) return []
      if (!(yield* this.waitUntilIdle())) return []
      // A clock set back makes a file staged since then look old.
      if (Date.now() < startedAt) return []
      if (this.listStoreFiles(storeFile)?.join("\n") !== storeFiles.join("\n")) return []
      return removeBinaries(this.root, garbage, startedAt)
    } catch {
      // A missing, busy or unreadable store leaves the references incomplete.
      return []
    } finally {
      for (const { db } of stores.values()) db.close()
    }
  }

  private *waitUntilIdle(): Generator<Pause, boolean, void> {
    for (let attempt = 0; !this.mayRemove(); attempt += 1) {
      if (attempt === BUSY_RETRIES) return false
      yield "busy"
    }
    return true
  }

  /** Side files past their grace period, and staging files a crash left behind. */
  private *findAged(now: number): Generator<Pause, Set<string>, void> {
    const aged = new Set<string>()
    const dir = binaryDir(this.root)
    const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter(isCollectableBinary) : []
    const isOver = startSlice()
    for (const name of names) {
      if (isBinaryAged(this.root, name, now)) aged.add(name)
      if (isOver()) yield "slice"
    }
    const present = new Set(names)
    for (const name of this.witnesses.keys()) {
      if (!present.has(name)) this.witnesses.delete(name)
    }
    return aged
  }

  /**
   * Every store file that may refer to a side file; null when `storeFile` may
   * not decide about them. A migration stages a new store beside the canonical
   * one with the same root, and its rows are not complete yet.
   */
  private listStoreFiles(storeFile: string): string[] | null {
    if (path.dirname(storeFile) !== this.sqliteDir) return null
    const names = fs.readdirSync(this.sqliteDir)
    if (names.some((name) => name.endsWith(".sqlite.migrating"))) return null
    const files = names.filter((name) => name.endsWith(".sqlite")).sort()
    if (!files.includes(path.basename(storeFile))) return null
    return files.map((name) => path.join(this.sqliteDir, name))
  }

  /**
   * Open a store on a connection of its own: the engine's writer would also
   * show rows of a transaction that may still be rolled back.
   */
  private openStore(file: string, stores: Map<string, OpenStore>): OpenStore {
    const known = stores.get(file)
    if (known) return known
    const db = openReadOnlySqlite(file)
    try {
      const format = db.prepare("SELECT value FROM idb_meta WHERE key = 'format'").get()
      if (format?.value !== SQLITE_IDB_SCHEMA_FORMAT) throw new Error("not an IndexedDB store")
      const store = {
        db,
        row: db.prepare("SELECT value, value_codec FROM idb_records WHERE row_id = ?"),
      }
      stores.set(file, store)
      return store
    } catch (error) {
      db.close()
      throw error
    }
  }

  /** Drop from `unproven` every file whose witness still refers to it. */
  private *checkWitnesses(
    unproven: Set<string>,
    storeFiles: readonly string[],
    stores: Map<string, OpenStore>
  ): Generator<Pause, void, void> {
    const isOver = startSlice()
    for (const name of [...unproven]) {
      const witness = this.witnesses.get(name)
      if (!witness || !unproven.has(name)) continue
      if (storeFiles.includes(witness.storeFile)) {
        const row = this.openStore(witness.storeFile, stores).row.get(witness.rowId) as
          { value: Uint8Array; value_codec: number } | undefined
        if (row) this.proveFrom(row.value, row.value_codec, witness, unproven)
      }
      if (unproven.has(name)) this.witnesses.delete(name)
      if (isOver()) yield "slice"
    }
  }

  /**
   * Read rows until every file in `unproven` has a witness. Newest rows first:
   * a file that has just aged usually belongs to one of them.
   */
  private *findReferences(
    unproven: Set<string>,
    storeFiles: readonly string[],
    stores: Map<string, OpenStore>
  ): Generator<Pause, void, void> {
    for (const storeFile of storeFiles) {
      if (unproven.size === 0) return
      // Rows of the other codec are returned without their value, so a long run
      // of them cannot keep one step of the query busy.
      const rows = this.openStore(storeFile, stores).db.prepare(
        `SELECT row_id, CASE value_codec WHEN ${VALUE_CODEC_ENVELOPE} THEN value END AS value ` +
          "FROM idb_records WHERE row_id < ? ORDER BY row_id DESC"
      )
      let before: number | null = Number.MAX_SAFE_INTEGER
      while (before !== null) {
        const isOver = startSlice()
        let next: number | null = null
        for (const row of rows.iterate(before) as Iterable<{
          row_id: number
          value: Uint8Array | null
        }>) {
          if (row.value) {
            const witness = { storeFile, rowId: row.row_id }
            this.proveFrom(row.value, VALUE_CODEC_ENVELOPE, witness, unproven)
            if (unproven.size === 0) return
          }
          if (isOver()) {
            next = row.row_id
            break
          }
        }
        before = next
        // Outside the loop above: a paused query would keep its snapshot open.
        if (before !== null) yield "slice"
      }
    }
  }

  private proveFrom(
    value: Uint8Array,
    codec: number,
    witness: Witness,
    unproven: Set<string>
  ): void {
    for (const name of collectBinaryRefsFromValue(value, codec, new Set())) {
      if (unproven.delete(name)) this.witnesses.set(name, witness)
    }
  }
}

/** True once per elapsed slice. */
function startSlice(): () => boolean {
  let end = performance.now() + SLICE_MS
  return () => {
    const now = performance.now()
    if (now < end) return false
    end = now + SLICE_MS
    return true
  }
}
