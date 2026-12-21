import {
  acquireWriterLease as acquireRawLease,
  hasLiveWriter as hasRawLiveWriter,
  WriterBusyError,
  type WriterLeaseStore,
} from "@/lib/db/sqlite-indexeddb"
import { DurabilityFault } from "./types"

type Store = WriterLeaseStore

export function hasLiveWriter(root: string, store: Store): boolean {
  return hasRawLiveWriter(root, store)
}

/** SQLite's kernel locks are released on process death, with no PID or stale-file heuristic. */
export function acquireWriterLease(
  root: string,
  store: Store,
  opts: { shared?: boolean } = {}
): () => void {
  try {
    return acquireRawLease(root, store, opts)
  } catch (error) {
    if (error instanceof WriterBusyError) {
      throw new DurabilityFault("writer-busy", error.message)
    }
    throw error
  }
}
