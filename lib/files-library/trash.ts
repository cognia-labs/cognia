/**
 * What "delete forever" means for each kind of Files item in the Trash
 * (ADR-0223). One rule, shared by the Trash's own "Delete forever" / "Empty
 * Trash" and by the 30-day purge (`./trash-purge-schedule.ts`):
 *
 * - **Files-owned** (an upload made straight into Files, or an image adopted
 *   from Files' own upload menu) — Files is its only home, so it is deleted,
 *   bytes included unless a conversation still references them.
 * - **Source still alive** (the artifact's or canvas document's conversation,
 *   or any conversation showing the image or file, still exists; a canvas
 *   document made outside any conversation counts as alive) — Files never
 *   deletes another surface's content. The item leaves the Trash as "removed
 *   from Files" (`hiddenAt`) and the source is untouched.
 * - **Source gone** — nothing outside Files holds the item any more. Its row
 *   and pin go, so media GC collects bytes nobody references; an orphaned
 *   artifact or canvas row (spared at its conversation's purge only because
 *   Files kept it) is deleted with it.
 * - **Workspace files** (ADR-0223 §8) follow their conversation: alive, the
 *   item is retired as "removed from Files"; gone, its row goes. The file on
 *   disk is never touched either way.
 */

import { MEDIA_CLAIM_GRACE_MS } from "@/lib/db/message-media"
import {
  deleteArtifactSourcesInTransaction,
  deleteCanvasSourceInTransaction,
  documentSourceTables,
  type DocumentSource,
} from "@/lib/db/document-sources"
import {
  deleteLibraryItemRows,
  deleteOwnedLibraryItem,
  resolveLibraryItemOrigins,
  retireTrashedLibraryItems,
  type LibraryItemSource,
} from "@/lib/db/files-library-items"
import type { LibraryItemKind, LibraryItemRow } from "@/lib/db/files-library-types"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"

/** Enough of a trashed item to decide and carry out its purge. */
export interface TrashPurgeTarget {
  key: string
  kind: LibraryItemKind
  sourceId: string
  ownedByFiles: boolean
  trashedAt?: number
  selected?: Pick<LibraryItemRow, "updatedAt" | "projectId" | "originSessionId" | "mediaHash">
  /** Something outside Files still holds the item (see module docs). */
  originAlive: boolean
}

export type TrashPurgeAction = "delete-owned" | "retire" | "delete-orphan"

export function trashPurgeAction(target: TrashPurgeTarget): TrashPurgeAction {
  if (target.ownedByFiles) return "delete-owned"
  return target.originAlive ? "retire" : "delete-orphan"
}

export interface TrashPurgeControl {
  signal?: AbortSignal
  assertAuthority?: () => void
}

export interface TrashPurgeDependencies extends TrashPurgeControl {
  deleteOwned: (key: string) => Promise<void>
  retire: (sources: readonly LibraryItemSource[]) => Promise<unknown>
  deleteRows: (keys: readonly string[]) => Promise<void>
  /** Delete an orphaned artifact / canvas row through the store that owns it. */
  deleteOrphanSource: (kind: "artifact" | "canvas", id: string) => Promise<void>
}

async function deleteOrphanSourceFromStore(
  kind: "artifact" | "canvas",
  id: string,
  expected: NonNullable<DocumentSource["loaded"]>
): Promise<void> {
  const scope = captureDatabaseScope()
  const { useArtifactStore } = await import("@/stores/artifact/artifact-store")
  scope.assertActive()
  const store = useArtifactStore.getState()
  if (kind === "artifact") {
    if (store.artifacts[id] === expected) store.deleteArtifact(id)
  } else if (store.canvasDocuments[id] === expected) {
    store.deleteCanvasDocument(id)
  }
}

export interface TrashPurgeOutcome {
  deleted: number
  retired: number
}

/** Purge `targets` from the Trash, each by `trashPurgeAction`. */
export async function purgeTrashedItems(
  targets: readonly TrashPurgeTarget[],
  dependencies: Partial<TrashPurgeDependencies> = {},
  cutoff?: number
): Promise<TrashPurgeOutcome> {
  if (!targets.length) return { deleted: 0, retired: 0 }
  const scope = captureDatabaseScope()
  const db = getDb()
  const graceMs = cutoff === undefined ? 0 : MEDIA_CLAIM_GRACE_MS
  const deps = {
    deleteOwned: (key: string) => deleteOwnedLibraryItem(key, graceMs),
    retire: retireTrashedLibraryItems,
    deleteRows: (keys: readonly string[]) => deleteLibraryItemRows(keys, graceMs),
    ...dependencies,
  }
  const selected = new Map(targets.map((target) => [target.key, target]))
  const { signal } = deps
  const assertWritable = () => {
    scope.assertActive()
    signal?.throwIfAborted()
    deps.assertAuthority?.()
  }
  const { deleted, retired, orphans } = await db.transaction(
    "rw",
    [
      db.libraryItems,
      db.messageMediaRefs,
      db.messageMedia,
      db.sessions,
      ...documentSourceTables(db, targets, "purge"),
    ],
    async (transaction) => {
      if (signal) {
        const abort = () => {
          try {
            transaction.abort()
          } catch (error) {
            // IndexedDB can finish committing before it dispatches the complete event.
            if (!(error instanceof Error) || error.name !== "InvalidStateError") throw error
          }
        }
        const detach = () => signal.removeEventListener("abort", abort)
        signal.addEventListener("abort", abort, { once: true })
        transaction.on("complete", detach)
        transaction.on("abort", detach)
        transaction.on("error", detach)
      }
      assertWritable()
      const retire: LibraryItemSource[] = []
      const orphans: (TrashPurgeTarget & { loaded?: DocumentSource["loaded"] })[] = []
      let deleted = 0
      const rows = await db.libraryItems.bulkGet([...selected.keys()])
      const sources = rows.filter(
        (row): row is LibraryItemRow =>
          row !== undefined && !row.ownedByFiles && row.trashedAt !== undefined
      )
      assertWritable()
      const origins = await resolveLibraryItemOrigins(db, sources)
      for (const row of rows) {
        if (row?.trashedAt === undefined || (cutoff !== undefined && row.trashedAt > cutoff))
          continue
        const target = selected.get(row.key)!
        const version = target.selected
        if (
          row.trashedAt !== target.trashedAt ||
          (version &&
            (version.updatedAt !== row.updatedAt ||
              version.projectId !== row.projectId ||
              version.originSessionId !== row.originSessionId ||
              version.mediaHash !== row.mediaHash)) ||
          (row.ownedByFiles === true) !== target.ownedByFiles ||
          row.kind !== target.kind ||
          row.sourceId !== target.sourceId
        )
          continue
        const origin = origins.get(row.key)
        if (origin && target.originAlive !== origin.originAlive) continue
        assertWritable()
        switch (trashPurgeAction(target)) {
          case "delete-owned":
            await deps.deleteOwned(target.key)
            deleted += 1
            break
          case "retire":
            retire.push({
              kind: target.kind,
              sourceId: target.sourceId,
              ...(origin?.document?.sessionId
                ? { originSessionId: origin.document.sessionId }
                : {}),
            })
            break
          case "delete-orphan":
            orphans.push({ ...target, loaded: origin?.document?.loaded })
            break
        }
      }
      assertWritable()
      if (retire.length > 0) await deps.retire(retire)
      assertWritable()
      if (orphans.length > 0) {
        await deps.deleteRows(orphans.map((orphan) => orphan.key))
        assertWritable()
        await deleteArtifactSourcesInTransaction(
          db,
          orphans.filter((item) => item.kind === "artifact").map((item) => item.sourceId)
        )
        for (const item of orphans) {
          if (item.kind === "canvas") await deleteCanvasSourceInTransaction(db, item.sourceId)
        }
        assertWritable()
      }
      return { deleted: deleted + orphans.length, retired: retire.length, orphans }
    }
  )
  for (const orphan of orphans) {
    if (orphan.kind === "artifact" || orphan.kind === "canvas") {
      scope.assertActive()
      if (deps.deleteOrphanSource) await deps.deleteOrphanSource(orphan.kind, orphan.sourceId)
      else if (orphan.loaded)
        await deleteOrphanSourceFromStore(orphan.kind, orphan.sourceId, orphan.loaded)
    }
  }
  return { deleted, retired }
}

/**
 * Whether something outside Files still holds each trashed row, read from the
 * rows themselves — the purge runs without the Files page, so it cannot ask
 * the aggregate.
 */
export async function resolveTrashPurgeTargets(
  rows: readonly LibraryItemRow[]
): Promise<TrashPurgeTarget[]> {
  const origins = await resolveLibraryItemOrigins(getDb(), rows)
  return rows.map((row) => {
    return {
      key: row.key,
      kind: row.kind,
      sourceId: row.sourceId,
      ownedByFiles: row.ownedByFiles === true,
      trashedAt: row.trashedAt,
      selected: {
        updatedAt: row.updatedAt,
        projectId: row.projectId,
        originSessionId: row.originSessionId,
        mediaHash: row.mediaHash,
      },
      originAlive: origins.get(row.key)!.originAlive,
    }
  })
}
