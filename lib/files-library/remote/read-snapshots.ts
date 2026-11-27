// Host-side read snapshots for `files_library_read_chunk` (ADR-0262 S2,
// audit F01/F02).
//
// A paired device reads a workspace file or a large document slice by slice.
// Each slice used to be read from the source again, so a file rewritten
// between slices, or a document edited, could reach the device as a splice of
// two versions that still passed the size check. Now the first slice of a read
// (offset 0) takes the whole content once, up to `FILES_REMOTE_MAX_BYTES`, and
// every later slice of that read is cut from the same bytes. Every slice
// carries `sha256:<hex>` of the whole snapshot as its version, so the device
// checks what it assembled against what the host read; an older device that
// only compares versions between slices still sees one stable version.
//
// A workspace file is read twice and kept only when both reads agree. The
// host's per-slice stat check (`read_stable_slice` in
// `crates/cognia-files/src/files.rs`) cannot see a same-size rewrite inside
// one timestamp tick; two equal reads can. A file still changing after that is
// refused with `files_workspace_changed`, never served from an older copy.

import { sha256Bytes } from "@/lib/utils/hash"
import type { LibraryItemWorkspaceLocation } from "@/lib/db/files-library-types"

import {
  FilesWorkspaceFileError,
  readWorkspaceFileBytes,
  type WorkspaceFileIoDeps,
} from "../workspace-files-io"
import {
  FILES_REMOTE_DIGEST_VERSION_PREFIX,
  FILES_REMOTE_MAX_BYTES,
  type FilesRemoteErrorCode,
} from "./types"

/** How long a snapshot nobody reads from is kept. */
export const READ_SNAPSHOT_IDLE_MS = 60_000
/** Most snapshots held at once, across devices and items. */
export const READ_SNAPSHOT_MAX_ENTRIES = 8
/** Most snapshot bytes held at once; the least recently read go first. */
export const READ_SNAPSHOT_MAX_TOTAL_BYTES = 4 * FILES_REMOTE_MAX_BYTES

/** How many extra whole reads a workspace snapshot may take to find two that agree. */
const WORKSPACE_SNAPSHOT_CONFIRMATIONS = 2

/** A read the host refuses, with the `files.errors.*` code the dispatcher passes on. */
export class FilesReadRefusal extends Error {
  constructor(readonly code: FilesRemoteErrorCode) {
    super(code)
    this.name = "FilesReadRefusal"
  }
}

/** The version a snapshot's slices carry: `sha256:<hex>` of its bytes. */
export async function snapshotVersion(bytes: Uint8Array): Promise<string> {
  return `${FILES_REMOTE_DIGEST_VERSION_PREFIX}${await sha256Bytes(bytes)}`
}

export interface ReadSnapshotSlice {
  bytes: Uint8Array
  size: number
  eof: boolean
  version: string
}

export interface ReadSnapshotCache {
  /**
   * The slice at `offset` of the read `id` names. Offset 0 always takes a
   * fresh snapshot; a later offset is cut from the read's snapshot, or from a
   * fresh one when it is gone (its version then differs, and the device
   * restarts). The snapshot is dropped once its last slice is served.
   */
  slice(
    id: string,
    offset: number,
    length: number,
    take: () => Promise<Uint8Array>,
    now?: number
  ): Promise<ReadSnapshotSlice>
  /** How many snapshots are held right now. */
  size(): number
  clear(): void
}

export interface ReadSnapshotCacheOptions {
  idleMs?: number
  maxEntries?: number
  maxTotalBytes?: number
}

interface HeldSnapshot {
  bytes: Uint8Array
  version: string
  lastReadAt: number
}

export function createReadSnapshotCache(options: ReadSnapshotCacheOptions = {}): ReadSnapshotCache {
  const idleMs = options.idleMs ?? READ_SNAPSHOT_IDLE_MS
  const maxEntries = options.maxEntries ?? READ_SNAPSHOT_MAX_ENTRIES
  const maxTotalBytes = options.maxTotalBytes ?? READ_SNAPSHOT_MAX_TOTAL_BYTES
  // Insertion order is read order: a snapshot is re-inserted on every read.
  const held = new Map<string, HeldSnapshot>()

  const evict = (now: number) => {
    let total = 0
    for (const [id, snapshot] of held) {
      if (now - snapshot.lastReadAt > idleMs) held.delete(id)
      else total += snapshot.bytes.byteLength
    }
    for (const [id, snapshot] of held) {
      if (held.size <= maxEntries && total <= maxTotalBytes) break
      held.delete(id)
      total -= snapshot.bytes.byteLength
    }
  }

  return {
    async slice(id, offset, length, take, now = Date.now()) {
      evict(now)
      let snapshot = offset === 0 ? undefined : held.get(id)
      if (!snapshot) {
        const bytes = await take()
        snapshot = { bytes, version: await snapshotVersion(bytes), lastReadAt: now }
      }
      const size = snapshot.bytes.byteLength
      const start = Math.min(offset, size)
      const end = Math.min(start + length, size)
      const eof = end >= size
      held.delete(id)
      if (!eof) {
        snapshot.lastReadAt = now
        held.set(id, snapshot)
        evict(now)
      }
      return { bytes: snapshot.bytes.subarray(start, end), size, eof, version: snapshot.version }
    },
    size: () => held.size,
    clear: () => held.clear(),
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let index = 0; index < a.byteLength; index += 1) {
    if (a[index] !== b[index]) return false
  }
  return true
}

/**
 * A workspace file's whole content for a paired device's read: two whole
 * reads that agree, up to `FILES_REMOTE_MAX_BYTES`. Refuses
 * `files_remote_too_large` over the ceiling and `files_workspace_changed`
 * when no two consecutive reads agree; a missing file stays
 * `files_workspace_missing`.
 */
export async function takeWorkspaceSnapshot(
  location: LibraryItemWorkspaceLocation,
  deps: WorkspaceFileIoDeps = {}
): Promise<Uint8Array> {
  const readWhole = async () => {
    try {
      return await readWorkspaceFileBytes(location, { maxBytes: FILES_REMOTE_MAX_BYTES }, deps)
    } catch (error) {
      if (error instanceof FilesWorkspaceFileError && error.code === "files_workspace_too_large") {
        throw new FilesReadRefusal("files_remote_too_large")
      }
      throw error
    }
  }
  let previous = await readWhole()
  for (let attempt = 0; attempt < WORKSPACE_SNAPSHOT_CONFIRMATIONS; attempt += 1) {
    const next = await readWhole()
    if (sameBytes(previous, next)) return next
    previous = next
  }
  throw new FilesWorkspaceFileError("files_workspace_changed")
}

/**
 * A document's UTF-8 bytes for a paired device's read. Refuses
 * `files_remote_not_found` when the document is gone and
 * `files_remote_too_large` over the ceiling.
 */
export function documentSnapshot(text: string | null): Uint8Array {
  if (text === null) throw new FilesReadRefusal("files_remote_not_found")
  const encoded = new TextEncoder().encode(text)
  if (encoded.byteLength > FILES_REMOTE_MAX_BYTES) {
    throw new FilesReadRefusal("files_remote_too_large")
  }
  return encoded
}
