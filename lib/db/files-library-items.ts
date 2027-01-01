/**
 * Files page item metadata (ADR-0200): favorites, folder membership, "last
 * opened from Files", "removed from Files", and the keep pins that let a kept
 * item outlive its source conversation.
 *
 * `libraryItems` is authoritative; the `library:` ref rows in
 * `messageMediaRefs` are derived from it. Every write that can change whether
 * an item is kept updates both in ONE transaction, and `reconcileLibraryPins`
 * rebuilds the pins from the rows (after a backup restore, or as self-repair).
 */

import type { Table } from "dexie"
import {
  collectUnreferencedMessageMedia,
  isConversationRefSession,
  LIBRARY_OWNER_PREFIX,
  LIBRARY_REF_SESSION_ID,
} from "./message-media-refs"
import type { MessageMediaRefRow } from "./message-media-refs"
import {
  DOCUMENT_SOURCE_BATCH_SIZE,
  documentOrigin,
  documentSourceTables,
  loadedArtifactSources,
  resolveDocumentSources,
  type DocumentSource,
} from "./document-sources"
import { captureDatabaseScope, getDb } from "./schema"
import {
  isLibraryItemKept,
  libraryItemKey,
  normalizeLibraryTags,
  originalMediaKey,
  ROOT_LIBRARY_FOLDER_ID,
  STANDALONE_CANVAS_SESSION_ID,
  type LibraryItemGeneratedVideo,
  type LibraryItemKind,
  type LibraryItemRow,
  type LibraryItemSnapshot,
} from "./files-library-types"
import { generatedVideoRecord } from "./media-generation-jobs"

type Db = ReturnType<typeof getDb>

export class LibraryItemError extends Error {
  constructor(
    readonly code:
      | "library_item_not_found"
      | "library_item_source_missing"
      | "library_item_trash_changed"
      | "library_item_owned"
      | "library_item_not_owned"
  ) {
    super(code)
    this.name = "LibraryItemError"
  }
}

/** Identity plus the context captured whenever Files writes an item row. */
export interface LibraryItemSource {
  kind: LibraryItemKind
  sourceId: string
  originSessionId?: string
  projectId?: string
  /** `messageMedia` key to pin while kept (images and uploads only). */
  mediaHash?: string
  snapshot?: LibraryItemSnapshot
}

/** `messageMediaRefs.messageId` of an item's pin / Files-owned source row. */
export function libraryPinOwner(key: string): string {
  return `${LIBRARY_OWNER_PREFIX}${key}`
}

function compact(row: LibraryItemRow): LibraryItemRow {
  const out = { ...row } as Record<string, unknown>
  for (const [field, value] of Object.entries(out)) if (value === undefined) delete out[field]
  return out as unknown as LibraryItemRow
}

/**
 * Make the pin rows of `row` match its keep state. Returns the hashes whose
 * pin was dropped so the caller can collect them after the transaction.
 * A Files-owned upload's owner row carries `sessionAsset`; it is the source,
 * so it is never replaced here — only removed when the row stops being kept.
 */
async function syncPin(db: Db, row: LibraryItemRow): Promise<string[]> {
  const owner = libraryPinOwner(row.key)
  const existing = await db.messageMediaRefs.where("messageId").equals(owner).toArray()
  const released: string[] = []
  if (isLibraryItemKept(row) && row.mediaHash) {
    const stale = existing.filter((ref) => ref.hash !== row.mediaHash)
    const held = existing.some((ref) => ref.hash === row.mediaHash)
    if (!held) {
      if (!(await db.messageMedia.where("hash").equals(row.mediaHash).count())) {
        throw new LibraryItemError("library_item_source_missing")
      }
      await db.messageMediaRefs.put({
        messageId: owner,
        sessionId: LIBRARY_REF_SESSION_ID,
        hash: row.mediaHash,
      })
    }
    for (const ref of stale) {
      await db.messageMediaRefs.delete([ref.messageId, ref.hash])
      released.push(ref.hash)
    }
    return released
  }
  for (const ref of existing) {
    await db.messageMediaRefs.delete([ref.messageId, ref.hash])
    released.push(ref.hash)
  }
  return released
}

function mergeSource(
  existing: LibraryItemRow | undefined,
  source: LibraryItemSource,
  now: number
): LibraryItemRow {
  const base: LibraryItemRow = existing ?? {
    key: libraryItemKey(source.kind, source.sourceId),
    kind: source.kind,
    sourceId: source.sourceId,
    createdAt: now,
    updatedAt: now,
  }
  const sessionId =
    source.kind === "artifact" ? loadedArtifactSources()[source.sourceId]?.sessionId : undefined
  return {
    ...base,
    originSessionId: sessionId ?? source.originSessionId ?? base.originSessionId,
    projectId: source.projectId ?? base.projectId,
    mediaHash: source.mediaHash ?? base.mediaHash,
    snapshot: source.snapshot ?? base.snapshot,
  }
}

/**
 * Apply one mutation to many items in ONE transaction, so a bulk action
 * either lands on every selected item or on none of them.
 */
async function writeItems(
  db: Db,
  sources: readonly LibraryItemSource[],
  change: (
    current: readonly (LibraryItemRow | undefined)[],
    now: number
  ) => LibraryItemRow[] | Promise<LibraryItemRow[]>,
  extraTables: readonly Table[] = []
): Promise<LibraryItemRow[]> {
  if (sources.length === 0) return []
  const scope = captureDatabaseScope()
  const released: string[] = []
  const keys = sources.map((source) => libraryItemKey(source.kind, source.sourceId))
  const result = await db.transaction(
    "rw",
    [db.libraryItems, db.messageMediaRefs, db.messageMedia, ...extraTables],
    async () => {
      const current = await db.libraryItems.bulkGet(keys)
      scope.assertActive()
      const now = Date.now()
      const changed = await change(current, now)
      const rows: LibraryItemRow[] = []
      for (const [index, next] of changed.entries()) {
        const previous = current[index]
        const wasKept = previous && isLibraryItemKept(previous)
        next.updatedAt = now
        next.keptAt = isLibraryItemKept(next) ? (wasKept ? (next.keptAt ?? now) : now) : undefined
        released.push(...(await syncPin(db, next)))
        rows.push(compact(next))
      }
      await db.libraryItems.bulkPut(rows)
      scope.assertActive()
      return rows
    }
  )
  if (released.length > 0) await collectUnreferencedMessageMedia(released, { db })
  return result
}

async function mutateItems(
  sources: readonly LibraryItemSource[],
  mutate: (row: LibraryItemRow, now: number) => LibraryItemRow
): Promise<LibraryItemRow[]> {
  return writeItems(getDb(), sources, (current, now) =>
    sources.map((source, index) => mutate(mergeSource(current[index], source, now), now))
  )
}

async function mutateItem(
  source: LibraryItemSource,
  mutate: (row: LibraryItemRow, now: number) => LibraryItemRow
): Promise<LibraryItemRow> {
  const [row] = await mutateItems([source], mutate)
  return row!
}

export async function getLibraryItem(key: string): Promise<LibraryItemRow | undefined> {
  return getDb().libraryItems.get(key)
}

/** Every item row. The table only holds items the user touched from Files. */
export async function listLibraryItems(): Promise<LibraryItemRow[]> {
  return getDb().libraryItems.toArray()
}

/** Record an open / preview / use from Files (drives the Recent tab). */
export async function touchLibraryItemOpened(source: LibraryItemSource): Promise<LibraryItemRow> {
  return mutateItem(source, (row, now) => ({ ...row, lastOpenedAt: now }))
}

/** Favoriting also brings a removed item back. A trashed item stays in the Trash. */
export async function setLibraryItemFavorite(
  source: LibraryItemSource,
  favorite: boolean
): Promise<LibraryItemRow> {
  const [row] = await setLibraryItemsFavorite([source], favorite)
  return row!
}

/** `setLibraryItemFavorite` over a selection, in one transaction. */
export async function setLibraryItemsFavorite(
  sources: readonly LibraryItemSource[],
  favorite: boolean
): Promise<LibraryItemRow[]> {
  return mutateItems(sources, (row, now) => ({
    ...row,
    favoritedAt: favorite ? (row.favoritedAt ?? now) : undefined,
    hiddenAt: favorite ? undefined : row.hiddenAt,
  }))
}

/** `null` takes the item out of the Folders tab; filing also brings a removed item back. */
export async function setLibraryItemFolder(
  source: LibraryItemSource,
  folderId: string | null
): Promise<LibraryItemRow> {
  const [row] = await setLibraryItemsFolder([source], folderId)
  return row!
}

/** `setLibraryItemFolder` over a selection, in one transaction. */
export async function setLibraryItemsFolder(
  sources: readonly LibraryItemSource[],
  folderId: string | null
): Promise<LibraryItemRow[]> {
  const db = getDb()
  const checkFolder = folderId !== null && folderId !== ROOT_LIBRARY_FOLDER_ID
  return writeItems(
    db,
    sources,
    async (current, now) => {
      if (checkFolder && !(await db.libraryFolders.get(folderId))) {
        throw new LibraryItemError("library_item_not_found")
      }
      return sources.map((source, index) => {
        const row = mergeSource(current[index], source, now)
        return {
          ...row,
          folderId: folderId ?? undefined,
          hiddenAt: folderId === null ? row.hiddenAt : undefined,
        }
      })
    },
    checkFolder ? [db.libraryFolders] : []
  )
}

/**
 * Move items to the Files Trash (ADR-0223). Favorite and folder are kept so a
 * restore puts each item back where it was, and the item stays kept — its
 * bytes stay pinned — until it is restored or purged.
 */
export async function trashLibraryItems(
  sources: readonly LibraryItemSource[]
): Promise<LibraryItemRow[]> {
  return mutateItems(sources, (row, now) => ({
    ...row,
    trashedAt: row.trashedAt ?? now,
    hiddenAt: undefined,
  }))
}

export async function resolveLibraryItemOrigins(
  db: Db,
  rows: readonly LibraryItemRow[]
): Promise<Map<string, { originAlive: boolean; document?: DocumentSource }>> {
  const scope = captureDatabaseScope()
  const documents = await resolveDocumentSources(db, rows)
  scope.assertActive()
  const mediaKeys = rows.flatMap((row) =>
    row.kind === "image"
      ? [row.sourceId]
      : row.kind === "session-upload"
        ? [originalMediaKey(row.sourceId)]
        : []
  )
  const refs = mediaKeys.length
    ? await db.messageMediaRefs.where("hash").anyOf(mediaKeys).toArray()
    : []
  const conversationsByHash = new Map<string, Set<string>>()
  for (const ref of refs) {
    if (!isConversationRefSession(ref.sessionId)) continue
    const set = conversationsByHash.get(ref.hash) ?? new Set<string>()
    set.add(ref.sessionId)
    conversationsByHash.set(ref.hash, set)
  }
  const candidateSessions = new Set<string>()
  for (const row of rows) {
    const document = documents.get(row.key)
    const sessionId = document ? document.sessionId : row.originSessionId
    if (sessionId && sessionId !== STANDALONE_CANVAS_SESSION_ID) candidateSessions.add(sessionId)
  }
  for (const set of conversationsByHash.values()) for (const id of set) candidateSessions.add(id)
  scope.assertActive()
  const sessions = await db.sessions.bulkGet([...candidateSessions])
  scope.assertActive()
  const live = new Set(sessions.flatMap((session) => (session ? [session.id] : [])))
  const anyLive = (hash: string) =>
    [...(conversationsByHash.get(hash) ?? [])].some((id) => live.has(id))

  const origins = new Map<string, { originAlive: boolean; document?: DocumentSource }>()
  for (const row of rows) {
    const document = documents.get(row.key)
    let originAlive: boolean
    switch (row.kind) {
      case "artifact":
      case "canvas": {
        const sessionId = document ? document.sessionId : row.originSessionId
        originAlive = documentOrigin(row.kind, sessionId, live, document?.installed).originAlive
        break
      }
      case "image":
        originAlive = anyLive(row.sourceId)
        break
      case "session-upload":
        originAlive = anyLive(originalMediaKey(row.sourceId))
        break
      case "upload":
        originAlive = true
        break
      case "workspace-file":
        originAlive = row.originSessionId ? live.has(row.originSessionId) : false
        break
    }
    origins.set(row.key, { originAlive, document })
  }
  return origins
}

export interface LibraryItemRestoreSource extends LibraryItemSource {
  originAlive: boolean
  trashedAt?: number
}

/** Take items out of the Trash, back to their favorite and folder. */
export async function restoreLibraryItems(
  sources: readonly LibraryItemRestoreSource[]
): Promise<LibraryItemRow[]> {
  const db = getDb()
  return writeItems(
    db,
    sources,
    async (current) => {
      const rows = current.map((row, index) => {
        const selected = sources[index]!.trashedAt
        if (
          row?.trashedAt === undefined ||
          (selected !== undefined && row.trashedAt !== selected)
        ) {
          throw new LibraryItemError("library_item_trash_changed")
        }
        return row
      })
      const origins = await resolveLibraryItemOrigins(db, rows)
      return rows.map((row) => {
        const next: LibraryItemRow = { ...row, trashedAt: undefined }
        const { originAlive, document } = origins.get(row.key)!
        if (document) {
          next.originSessionId =
            row.kind === "canvas" && document.sessionId === STANDALONE_CANVAS_SESSION_ID
              ? undefined
              : document.sessionId
          next.projectId = document.projectId ?? row.projectId
        }
        if (!originAlive && !isLibraryItemKept(next)) next.folderId = ROOT_LIBRARY_FOLDER_ID
        return next
      })
    },
    [db.sessions, ...documentSourceTables(db, sources, "read")]
  )
}

/**
 * End a trashed item whose source still lives in a conversation: it leaves
 * the Trash as "removed from Files" (`hiddenAt`), its favorite and folder go,
 * and the source itself is untouched. The purge's answer for every kind Files
 * does not own while that source is alive.
 */
export async function retireTrashedLibraryItems(
  sources: readonly LibraryItemSource[]
): Promise<LibraryItemRow[]> {
  return mutateItems(sources, (row, now) => ({
    ...row,
    trashedAt: undefined,
    favoritedAt: undefined,
    folderId: undefined,
    hiddenAt: now,
  }))
}

/**
 * Drop item rows and their pins outright. For a trashed item nothing else
 * holds any more: once the pin goes, media GC takes bytes nobody references.
 * Never used on a Files-owned upload — `deleteOwnedLibraryItem` is its delete.
 */
export function deleteLibraryItemRows(keys: readonly string[], graceMs = 0): Promise<void> {
  return deletePinnedItems(keys, "orphan", graceMs)
}

async function deletePinnedItems(
  keys: readonly string[],
  ownership: "owned" | "orphan",
  graceMs: number
): Promise<void> {
  if (keys.length === 0) return
  const db = getDb()
  const released = await db.transaction("rw", db.libraryItems, db.messageMediaRefs, async () => {
    const rows = (await db.libraryItems.bulkGet([...keys])).filter(
      (row): row is LibraryItemRow => row !== undefined
    )
    const owned = ownership === "owned"
    if (rows.some((row) => (row.ownedByFiles === true) !== owned)) {
      throw new LibraryItemError(owned ? "library_item_not_owned" : "library_item_owned")
    }
    const owners = rows.map((row) => libraryPinOwner(row.key))
    const refs = owners.length
      ? await db.messageMediaRefs.where("messageId").anyOf(owners).toArray()
      : []
    for (const ref of refs) await db.messageMediaRefs.delete([ref.messageId, ref.hash])
    await db.libraryItems.bulkDelete(rows.map((row) => row.key))
    return refs.map((ref) => ref.hash)
  })
  if (released.length > 0) await collectUnreferencedMessageMedia(released, { db, graceMs })
}

/** Trashed rows whose `trashedAt` is at or before `cutoff`, via the index. */
export async function listTrashedLibraryItemsBefore(cutoff: number): Promise<LibraryItemRow[]> {
  const rows: LibraryItemRow[] = []
  for await (const batch of expiredLibraryItemBatches(cutoff)) rows.push(...batch)
  return rows
}

export async function* expiredLibraryItemBatches(cutoff: number): AsyncGenerator<LibraryItemRow[]> {
  const scope = captureDatabaseScope()
  const db = getDb()
  const keys = await db.libraryItems.where("trashedAt").belowOrEqual(cutoff).primaryKeys()
  for (let start = 0; start < keys.length; start += DOCUMENT_SOURCE_BATCH_SIZE) {
    scope.assertActive()
    const rows = await db.libraryItems.bulkGet(
      keys.slice(start, start + DOCUMENT_SOURCE_BATCH_SIZE)
    )
    scope.assertActive()
    const expired = rows.filter(
      (row): row is LibraryItemRow => row?.trashedAt !== undefined && row.trashedAt <= cutoff
    )
    if (expired.length) yield expired
  }
}

/**
 * Show `name` in Files instead of the source's title; `null` (or a blank
 * name) goes back to the source's title. For kinds Files must not rename at
 * the source — see `LibraryItemRow.displayName`.
 */
export async function setLibraryItemDisplayName(
  source: LibraryItemSource,
  name: string | null
): Promise<LibraryItemRow> {
  const trimmed = name?.trim()
  return mutateItem(source, (row) => ({ ...row, displayName: trimmed || undefined }))
}

/**
 * Replace the tags on `sources` in one transaction. Tags are lightweight
 * organizational metadata and do NOT mark an item kept (`isLibraryItemKept`).
 */
export async function setLibraryItemsTags(
  sources: readonly LibraryItemSource[],
  tags: readonly string[]
): Promise<LibraryItemRow[]> {
  const normalized = normalizeLibraryTags(tags)
  return mutateItems(sources, (row) => ({
    ...row,
    tags: normalized.length > 0 ? normalized : undefined,
  }))
}

export async function setLibraryItemTags(
  source: LibraryItemSource,
  tags: readonly string[]
): Promise<LibraryItemRow> {
  const [row] = await setLibraryItemsTags([source], tags)
  return row!
}

/**
 * Remember that a share link made from Files carries these items. Codes no
 * longer in `liveCodes` (revoked, expired or forgotten links) are dropped on
 * the way, so the list never outgrows the links that still exist. Sharing
 * does not keep an item: the share holds its own copy of the bytes.
 */
export async function recordLibraryItemsShared(
  sources: readonly LibraryItemSource[],
  code: string,
  liveCodes: ReadonlySet<string>
): Promise<LibraryItemRow[]> {
  return mutateItems(sources, (row) => {
    const kept = (row.sharedLinkCodes ?? []).filter(
      (existing) => existing !== code && liveCodes.has(existing)
    )
    return { ...row, sharedLinkCodes: [...kept, code] }
  })
}

/**
 * Adopt an item as uploaded straight into Files (an image ingested from the
 * Files "New → Upload" menu). Owned items are always kept and are deleted,
 * not hidden.
 */
export async function markLibraryItemOwned(source: LibraryItemSource): Promise<LibraryItemRow> {
  return mutateItem(source, (row, now) => ({
    ...row,
    ownedByFiles: true,
    hiddenAt: undefined,
    trashedAt: undefined,
    lastOpenedAt: now,
  }))
}

/**
 * Delete an item uploaded straight into Files, bytes included (unless another
 * owner — a conversation that used it — still references them).
 */
export function deleteOwnedLibraryItem(key: string, graceMs = 0): Promise<void> {
  return deletePinnedItems([key], "owned", graceMs)
}

/**
 * Before a conversation's video jobs are deleted with it (ADR-0205), copy
 * what each generated video's job recorded onto the Files items that outlive
 * the conversation with the same bytes: its kept conversation upload
 * (`session-upload:<contentHash>`) and any upload made straight into Files.
 * Otherwise such an item loses its prompt and model the moment the job row
 * goes. An item that already carries a copy (taken when it was kept) keeps it.
 *
 * Runs inside the caller's delete transaction, before the conversation's media
 * refs and jobs are removed; the transaction must include `libraryItems`,
 * `messageMediaRefs` and `mediaGenerationJobs`. Returns how many items gained
 * a copy.
 */
export async function preserveGeneratedVideoRecords(
  db: Db,
  sessionIds: readonly string[]
): Promise<number> {
  if (sessionIds.length === 0) return 0
  const jobs = await db.mediaGenerationJobs
    .where("sessionId")
    .anyOf([...sessionIds])
    .filter((row) => row.status === "succeeded" && row.result?.content.kind === "session-asset")
    .toArray()
  if (jobs.length === 0) return 0

  const assetKey = (sessionId: string, assetId: string) => `${sessionId}\u0000${assetId}`
  const hashOfAsset = new Map<string, string>()
  const refs = await db.messageMediaRefs
    .where("sessionId")
    .anyOf([...sessionIds])
    .toArray()
  for (const { sessionAsset } of refs) {
    if (sessionAsset) {
      hashOfAsset.set(
        assetKey(sessionAsset.sessionId, sessionAsset.assetId),
        sessionAsset.contentHash
      )
    }
  }
  const recordByHash = new Map<string, LibraryItemGeneratedVideo>()
  for (const job of jobs) {
    const content = job.result?.content
    if (content?.kind !== "session-asset") continue
    const hash = hashOfAsset.get(assetKey(content.sessionId, content.assetId))
    if (hash && !recordByHash.has(hash)) recordByHash.set(hash, generatedVideoRecord(job))
  }
  if (recordByHash.size === 0) return 0

  const hashOfItem = new Map<string, string>()
  for (const hash of recordByHash.keys())
    hashOfItem.set(libraryItemKey("session-upload", hash), hash)
  // A Files upload's owner ref carries its source, content hash included.
  const owners = await db.messageMediaRefs
    .where("messageId")
    .startsWith(LIBRARY_OWNER_PREFIX)
    .filter(
      (ref) => ref.sessionAsset !== undefined && recordByHash.has(ref.sessionAsset.contentHash)
    )
    .toArray()
  for (const ref of owners) {
    hashOfItem.set(ref.messageId.slice(LIBRARY_OWNER_PREFIX.length), ref.sessionAsset!.contentHash)
  }

  let preserved = 0
  for (const row of await db.libraryItems.bulkGet([...hashOfItem.keys()])) {
    if (!row?.snapshot || row.snapshot.generated) continue
    const generated = recordByHash.get(hashOfItem.get(row.key)!)!
    // Not a change the user made, so `updatedAt` stays.
    await db.libraryItems.put({ ...row, snapshot: { ...row.snapshot, generated } })
    preserved += 1
  }
  return preserved
}

export interface KeptSessionSources {
  artifactIds: Set<string>
  canvasIds: Set<string>
}

export async function listKeptSourceIdsForSessions(
  db: ReturnType<typeof getDb>,
  sessionIds: readonly string[]
): Promise<Map<string, KeptSessionSources>> {
  const kept = new Map<string, KeptSessionSources>()
  for (const id of sessionIds) kept.set(id, { artifactIds: new Set(), canvasIds: new Set() })
  await db.libraryItems
    .where("originSessionId")
    .anyOf(sessionIds)
    .each((row) => {
      if (!isLibraryItemKept(row)) return
      const sources = kept.get(row.originSessionId!)!
      if (row.kind === "artifact") sources.artifactIds.add(row.sourceId)
      else if (row.kind === "canvas") sources.canvasIds.add(row.sourceId)
    })
  return kept
}

/**
 * Rebuild the `library:` pins from `libraryItems`: add a missing pin whose
 * bytes are still held, drop a pin no kept row wants. A Files-owned upload's
 * owner row is kept while its item row exists.
 */
export async function reconcileLibraryPins(
  db = getDb()
): Promise<{ added: number; removed: number }> {
  const outcome = await db.transaction(
    "rw",
    db.libraryItems,
    db.messageMediaRefs,
    db.messageMedia,
    async () => {
      const rows = await db.libraryItems.toArray()
      const byOwner = new Map(rows.map((row) => [libraryPinOwner(row.key), row]))
      const refs = await db.messageMediaRefs
        .where("messageId")
        .startsWith(LIBRARY_OWNER_PREFIX)
        .toArray()
      const released: string[] = []
      const held = new Set<string>()
      for (const ref of refs) {
        const row = byOwner.get(ref.messageId)
        const wanted =
          row !== undefined &&
          (ref.sessionAsset !== undefined
            ? row.ownedByFiles === true
            : isLibraryItemKept(row) && row.mediaHash === ref.hash)
        if (wanted) {
          held.add(ref.messageId)
          continue
        }
        await db.messageMediaRefs.delete([ref.messageId, ref.hash])
        released.push(ref.hash)
      }
      let added = 0
      for (const row of rows) {
        const owner = libraryPinOwner(row.key)
        if (held.has(owner) || !isLibraryItemKept(row) || !row.mediaHash) continue
        if (!(await db.messageMedia.where("hash").equals(row.mediaHash).count())) continue
        await db.messageMediaRefs.put({
          messageId: owner,
          sessionId: LIBRARY_REF_SESSION_ID,
          hash: row.mediaHash,
        } satisfies MessageMediaRefRow)
        added += 1
      }
      return { added, released }
    }
  )
  if (outcome.released.length > 0) await collectUnreferencedMessageMedia(outcome.released, { db })
  return { added: outcome.added, removed: outcome.released.length }
}

/**
 * The tables {@link deleteLibraryItemsForProjectInTransaction} touches, for the
 * caller that opens the transaction (the workspace cascade in
 * `lib/db/project-scope.ts`).
 */
export function libraryProjectCascadeTables(db: Db) {
  return [
    db.libraryItems,
    db.messageMediaRefs,
    db.sessions,
    db.artifacts,
    db.artifactVersions,
    db.canvasDocuments,
  ]
}

export async function resolveProjectLibraryItemOrigins(db: Db, projectId: string) {
  const labeled = await db.libraryItems.where("projectId").equals(projectId).toArray()
  // An older canvas entry can lack its origin too. One made in the workbench has none.
  const canvases = labeled.filter((row) => row.kind === "canvas" && !row.originSessionId)
  const documents = await db.canvasDocuments.bulkGet(canvases.map((row) => row.sourceId))
  for (const [index, document] of documents.entries()) {
    const origin = document?.sessionId
    if (!origin || origin === STANDALONE_CANVAS_SESSION_ID) continue
    const row = canvases[index]!
    row.originSessionId = origin
    await db.libraryItems.update(row.key, { originSessionId: origin })
  }
  const missing = labeled.filter((row) => row.kind === "artifact" && !row.originSessionId)
  // Older moves could restamp the artifact before Files recorded its conversation.
  for (let start = 0; start < missing.length; start += 64) {
    const batch = missing.slice(start, start + 64)
    const sources = await db.artifacts.bulkGet(batch.map((row) => row.sourceId))
    for (const [index, source] of sources.entries()) {
      if (!source?.sessionId) continue
      const row = batch[index]!
      row.originSessionId = source.sessionId
      await db.libraryItems.update(row.key, { originSessionId: source.sessionId })
      if (source.projectId && source.projectId !== projectId) {
        await db.artifactVersions
          .where("artifactId")
          .equals(source.id)
          .and((version) => version.projectId === projectId)
          .modify({ projectId: source.projectId })
      }
    }
  }
  return labeled
}

/**
 * Project "delete data" cascade: the project's Files items and their pins go,
 * inside the caller's transaction (it must hold
 * {@link libraryProjectCascadeTables}), so the workspace's conversations and
 * the items kept from them leave together or not at all.
 *
 * Ownership follows the conversation, not the label. An item stamped
 * with the workspace whose origin conversation now lives in another workspace
 * belongs there: it is relabeled instead of deleted, and one whose
 * conversation names no workspace is left alone. An item kept from one of the
 * workspace's own conversations (`sessionIds`) goes whatever workspace it was
 * stamped with, and so does a stamped item whose conversation is gone.
 *
 * Returns the media hashes whose pins were dropped; the caller collects the
 * unreferenced ones once the transaction commits.
 */
export async function deleteLibraryItemsForProjectInTransaction(
  db: Db,
  projectId: string,
  sessionIds: readonly string[] = []
): Promise<{ count: number; released: string[] }> {
  const own = new Set(sessionIds)
  const labeled = await resolveProjectLibraryItemOrigins(db, projectId)
  const originIds = [
    ...new Set(
      labeled.flatMap((row) =>
        row.originSessionId && !own.has(row.originSessionId) ? [row.originSessionId] : []
      )
    ),
  ]
  const holders = new Map(
    (await db.sessions.bulkGet(originIds)).flatMap((session) =>
      session ? [[session.id, session.projectId] as const] : []
    )
  )
  const byKey = new Map<string, LibraryItemRow>()
  for (const row of labeled) {
    const origin = row.originSessionId
    if (!origin || own.has(origin) || !holders.has(origin)) {
      byKey.set(row.key, row)
      continue
    }
    const owner = holders.get(origin)
    if (owner && owner !== projectId) await db.libraryItems.update(row.key, { projectId: owner })
  }
  if (own.size > 0) {
    for (const row of await db.libraryItems
      .where("originSessionId")
      .anyOf([...own])
      .toArray()) {
      byKey.set(row.key, row)
    }
  }
  const rows = [...byKey.values()]
  const owners = rows.map((row) => libraryPinOwner(row.key))
  const refs = owners.length
    ? await db.messageMediaRefs.where("messageId").anyOf(owners).toArray()
    : []
  for (const ref of refs) await db.messageMediaRefs.delete([ref.messageId, ref.hash])
  await db.libraryItems.bulkDelete(rows.map((row) => row.key))
  return { count: rows.length, released: refs.map((ref) => ref.hash) }
}

/** Full wipe ("clear all data"): all Files tables and every `library:` ref row. */
export async function clearLibraryData(): Promise<void> {
  const db = getDb()
  const released = await db.transaction(
    "rw",
    [
      db.libraryItems,
      db.libraryFolders,
      db.libraryCollections,
      db.libraryTextSegments,
      db.messageMediaRefs,
    ],
    async () => {
      const refs = await db.messageMediaRefs
        .where("messageId")
        .startsWith(LIBRARY_OWNER_PREFIX)
        .toArray()
      for (const ref of refs) await db.messageMediaRefs.delete([ref.messageId, ref.hash])
      await db.libraryItems.clear()
      await db.libraryFolders.clear()
      await db.libraryCollections.clear()
      await db.libraryTextSegments.clear()
      return refs.map((ref) => ref.hash)
    }
  )
  if (released.length > 0) await collectUnreferencedMessageMedia(released, { db, graceMs: 0 })
}
