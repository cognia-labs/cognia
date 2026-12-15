/**
 * The read-only inspection behind `cognia-agent durability verify`.
 *
 * Verify never changes a byte of the account root: SQLite can create WAL/SHM
 * files even for a read-only connection, so it reads an exact disposable copy.
 * The Host backup runs it over every staged brain root before sealing an
 * archive (`crates/cognia-companion/src/backup.rs`).
 */
import fs from "node:fs"
import path from "node:path"
import os from "node:os"

import { readSqliteState, sqliteFile } from "./sqlite"
import { decodeDurableValue } from "./value-codec"
import {
  DURABILITY_BACKEND,
  DurabilityFault,
  type DurabilityBackendId,
  type DurabilityState,
} from "./types"

export interface DurabilityStatus {
  root: string
  backend: DurabilityBackendId
  sqlitePresent: boolean
  sqliteSequence: number | null
  faults: Array<{ code: string; message: string; sequence: number | null }>
}

function recordFault(status: DurabilityStatus, error: unknown): void {
  if (error instanceof DurabilityFault) {
    status.faults.push({ code: error.code, message: error.message, sequence: error.sequence })
    return
  }
  status.faults.push({
    code: "store-corrupt",
    message: error instanceof Error ? error.message : String(error),
    sequence: null,
  })
}

const SQLITE_FILES = ["", "-wal", "-journal"]

function fileVersion(file: string): string | undefined {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false })
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

/**
 * Even a read-only SQLite backup can update the live WAL read marks in -shm.
 * Copy only across a stable interval. A checkpoint that moves pages to the
 * main file invalidates the entire copy, including any previously copied WAL.
 */
function readStableCopy(root: string): DurabilityState {
  const source = sqliteFile(root)
  for (let attempt = 0; attempt < 2; attempt++) {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-verify-"))
    try {
      const file = sqliteFile(temporary)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const before = SQLITE_FILES.map((suffix) => fileVersion(source + suffix))
      try {
        SQLITE_FILES.forEach((suffix, index) => {
          if (before[index]) fs.copyFileSync(source + suffix, file + suffix)
        })
      } catch (error) {
        // SQLite may remove a journal between stat and copy.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }
      if (SQLITE_FILES.every((suffix, index) => before[index] === fileVersion(source + suffix))) {
        return readSqliteState(temporary)
      }
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  }
  throw new DurabilityFault("writer-busy", "sqlite files changed during verification")
}

/**
 * Inspect an account's store: SQLite `integrity_check`, a full materialisation
 * and a decode of every value (including its binary side files).
 */
export async function verifyDurability(root: string): Promise<DurabilityStatus> {
  const status: DurabilityStatus = {
    root,
    backend: DURABILITY_BACKEND,
    sqlitePresent: fs.existsSync(sqliteFile(root)),
    sqliteSequence: null,
    faults: [],
  }
  try {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new DurabilityFault("store-corrupt", `durability root is not a directory: ${root}`)
    }
    if (!status.sqlitePresent) {
      throw new DurabilityFault("store-corrupt", `no SQLite store at ${sqliteFile(root)}`)
    }
    const state = readStableCopy(root)
    assertDecodable(root, state)
    status.sqliteSequence = state.sequence
  } catch (error) {
    recordFault(status, error)
  }
  return status
}

function assertDecodable(root: string, state: DurabilityState): void {
  for (const entry of Object.values(state.dbs)) {
    for (const rows of Object.values(entry.rows)) {
      for (const value of Object.values(rows)) decodeDurableValue(value, root)
    }
  }
}
