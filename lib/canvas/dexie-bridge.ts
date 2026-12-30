"use client"

/**
 * Bridges the in-memory canvas state (Zustand-backed `useArtifactStore`
 * for documents + versions, `useCommentStore` for comments) with the
 * Dexie canvas tables.
 *
 * Dexie is AUTHORITATIVE for documents and versions from persist v7 on.
 * `partialize` used to write every canvas document into the
 * `cognia-artifacts` localStorage blob in full, on every state change —
 * and `editorContext.selection` changes on every cursor move, so moving
 * the caret through one large document re-stringified all of them. Now
 * the store keeps the working copy in memory and this bridge owns the
 * durable one:
 *
 *   - Hydration seeds the store from Dexie for every document memory
 *     does not already hold. Memory still wins on a conflict — it is
 *     what the user is editing right now, which is newer than the row.
 *   - Subscription: every store change diffs against the mirror and
 *     writes adds/updates/deletes into Dexie. Versions are flattened
 *     out of each document's nested `versions[]` array into the
 *     dedicated `canvasVersions` table so the backup importer can
 *     restore them on a different device.
 *
 * Two safety rules the account lifecycle forces, shared with
 * `lib/artifacts/dexie-bridge.ts`:
 *
 *   1. **Never write to a database this mirror was not built against.**
 *      Locking an account clears the Dexie selection BEFORE it clears
 *      the store, so a live subscription would observe an empty store
 *      pointed at another database and delete every row in it.
 *   2. **A failed hydration disables writes.** Deletes are
 *      derived from "in the mirror, absent from memory"; if hydration
 *      threw, memory is an unknown subset of the table.
 *
 * Comment-store comments are mirrored verbatim with timestamps
 * normalised to numbers. `canvasSessions` is NOT this bridge's to
 * mirror — it already has live writers (`collaboration/crdt-store.ts`
 * on session create/join/leave, and `lib/plugin/api/canvas-api.ts`),
 * which write it directly. All this bridge does with that table is
 * cascade the delete when its document goes away.
 */

import type {
  CanvasDocument,
  CanvasDocumentVersion,
  CanvasPendingReview,
} from "@cognia/plugin-contract/types/artifact/artifact"
import type { CanvasComment } from "@cognia/plugin-contract/types/canvas/collaboration"
import { rehydrateCanvasDocument, useArtifactStore } from "@/stores/artifact/artifact-store"
import { useCommentStore } from "@/stores/canvas/comment-store"
import { activeDatabaseName, getDb } from "@/lib/db/schema"
import { deleteCanvasSourceInTransaction } from "@/lib/db/document-sources"
import { registerPendingAccountWriteFlusher } from "@/lib/accounts/pending-write-flush"
import type { CanvasCommentRow, CanvasDocumentRow, CanvasVersionRow } from "@/lib/db/canvas-types"
import type { ContextCommentRow } from "@cognia/plugin-contract/types/context-comment"
import { canvasCommentRowFromContext, contextCommentRowFromCanvas } from "@/lib/db/context-comments"
import { loggers } from "@cognia/logging"

/**
 * How long a burst of edits may accumulate before it reaches Dexie. The editor
 * already commits on a typing pause, so this only coalesces what survives that:
 * cursor moves, selection changes, autosave ticks.
 */
const DOCUMENT_SYNC_DEBOUNCE_MS = 500
const MAX_RETRY_DELAY_MS = 30_000

let activeBridge: {
  dispose: () => void
  cancel: () => void
  loadVersions: (documentId: string) => Promise<CanvasDocumentVersion[]>
} | null = null

interface CanvasMirrorState {
  mirroredDocs: Record<string, CanvasDocument>
  /**
   * The proposal last written per document. A review lives in a different store
   * map from the document, so its change does not alter the document's object
   * identity and the identity bail below would skip the write.
   */
  mirroredReviews: Record<string, CanvasPendingReview | undefined>
  /**
   * Version IDs currently known to this mirror, keyed by document ID.
   *
   * Versions are loaded lazily per document rather than hydrated in bulk on
   * boot, so this map ONLY holds version IDs that were loaded via
   * {@link loadCanvasDocumentVersions} or created in memory during this
   * session — unloaded versions on disk are never mistaken for deletions.
   */
  mirroredVersionIdsByDoc: Map<string, Set<string>>
  loadedVersionDocIds: Set<string>
  mirroredComments: Map<string, CanvasComment>
  /** Which database this mirror describes — see rule 1 in the header. */
  mirroredDbName: string | null
}

interface CanvasSnapshot {
  docs: Record<string, CanvasDocument>
  reviews: Record<string, CanvasPendingReview>
}

interface CanvasChanges {
  documents: Map<string, CanvasDocument | null>
  reviews: Map<string, CanvasPendingReview | null>
  removedVersions: Map<string, Set<string>>
  comments: Map<string, CanvasComment | null>
}

// Database names identify both account and Host. Keep uncommitted content in
// memory only and serialize a returning Host behind its own final transaction.
const retainedWrites = new Map<string, Promise<CanvasChanges | undefined>>()

function retainChanges(
  mirror: CanvasMirrorState,
  snapshot: CanvasSnapshot | null,
  comments: Record<string, CanvasComment[]> | null,
  changes: CanvasChanges = {
    documents: new Map(),
    reviews: new Map(),
    removedVersions: new Map(),
    comments: new Map(),
  }
): CanvasChanges {
  if (snapshot) {
    for (const id of Object.keys(mirror.mirroredDocs)) {
      if (snapshot.docs[id]) continue
      changes.documents.set(id, null)
      changes.reviews.delete(id)
      changes.removedVersions.delete(id)
    }
    for (const [id, doc] of Object.entries(snapshot.docs)) {
      const review = snapshot.reviews[id]
      if (mirror.mirroredReviews[id] !== review) changes.reviews.set(id, review ?? null)
      if (mirror.mirroredDocs[id] === doc) continue
      const known = mirror.mirroredVersionIdsByDoc.get(id)
      const removed = new Set([...(changes.removedVersions.get(id) ?? []), ...(known ?? [])])
      const versions = new Map(changes.documents.get(id)?.versions?.map((v) => [v.id, v]))
      for (const version of doc.versions ?? []) {
        removed.delete(version.id)
        if (!known?.has(version.id)) versions.set(version.id, version)
      }
      for (const versionId of removed) versions.delete(versionId)
      if (removed.size) changes.removedVersions.set(id, removed)
      else changes.removedVersions.delete(id)
      changes.documents.set(id, { ...doc, versions: [...versions.values()] })
    }
  }
  if (comments) {
    const removed = new Set(mirror.mirroredComments.keys())
    for (const list of Object.values(comments)) {
      for (const comment of list) {
        removed.delete(comment.id)
        if (mirror.mirroredComments.get(comment.id) !== comment)
          changes.comments.set(comment.id, comment)
      }
    }
    for (const id of removed) changes.comments.set(id, null)
  }
  return changes
}

function createEmptyMirrorState(): CanvasMirrorState {
  return {
    mirroredDocs: {},
    mirroredReviews: {},
    mirroredVersionIdsByDoc: new Map(),
    loadedVersionDocIds: new Set(),
    mirroredComments: new Map(),
    mirroredDbName: null,
  }
}

/**
 * Lazily load persisted versions for one canvas document via the `documentId`
 * index and merge them into `useArtifactStore`. Safe no-op when the bridge is
 * not active (SSR or isolated component tests).
 */
export function loadCanvasDocumentVersions(documentId: string): Promise<CanvasDocumentVersion[]> {
  if (!documentId || !activeBridge) return Promise.resolve([])
  return activeBridge.loadVersions(documentId)
}

/** Test-only: cancel active timers/subscriptions and drop the active bridge. */
export function __resetCanvasDexieBridgeForTesting(): void {
  activeBridge?.cancel()
  activeBridge = null
  retainedWrites.clear()
}

function dateMs(d: Date | string | undefined): number {
  if (!d) return 0
  return d instanceof Date ? d.getTime() : new Date(d).getTime()
}

function docToRow(doc: CanvasDocument, pendingReview?: CanvasPendingReview): CanvasDocumentRow {
  return {
    id: doc.id,
    sessionId: doc.sessionId,
    // Workspace isolation (Dexie v86) — mirror the doc's owning project so the
    // backup format + cascade delete partition canvas docs per workspace.
    projectId: doc.projectId,
    title: doc.title,
    content: doc.content,
    language: doc.language,
    type: doc.type,
    createdAt: dateMs(doc.createdAt),
    updatedAt: dateMs(doc.updatedAt),
    editorContext: doc.editorContext,
    aiSuggestions: doc.aiSuggestions,
    currentVersionId: doc.currentVersionId,
    // Dropped by this mirror until persist v7. Invisible while localStorage
    // was authoritative; a broken "return to the artifact this came from" the
    // moment it stopped being.
    sourceArtifactId: doc.sourceArtifactId,
    returnContext: doc.returnContext,
    authoringOrigin: doc.authoringOrigin,
    ...(doc.createdBy ? { createdBy: doc.createdBy } : {}),
    aiWorkbench: doc.aiWorkbench,
    ...(pendingReview ? { pendingReview } : {}),
  }
}

function versionToRow(documentId: string, v: CanvasDocumentVersion): CanvasVersionRow {
  return {
    id: v.id,
    documentId,
    content: v.content,
    title: v.title,
    createdAt: dateMs(v.createdAt),
    description: v.description,
    isAutoSave: v.isAutoSave,
  }
}

function commentToRow(c: CanvasComment): CanvasCommentRow {
  return {
    ...c,
    createdAt: dateMs(c.createdAt),
    updatedAt: c.updatedAt ? dateMs(c.updatedAt) : undefined,
    resolvedAt: c.resolvedAt ? dateMs(c.resolvedAt) : undefined,
  }
}

/**
 * Sync the documents + their nested versions to Dexie. Versions are
 * flattened so a single backup-restore round-trip on a new device
 * preserves the full snapshot history. Bulk writes happen inside one
 * Dexie transaction so a partial failure rolls back.
 */
async function syncDocumentsAndVersions(
  mirror: CanvasMirrorState,
  next: Record<string, CanvasDocument>,
  reviews: Record<string, CanvasPendingReview> = {}
): Promise<void> {
  const db = getDb()
  // Rule 1 — see the module header. The mirror describes one database; a
  // different one means the account changed under us and the provider is about
  // to restart the bridge.
  if (mirror.mirroredDbName !== null && db.name !== mirror.mirroredDbName) return
  const prevIds = new Set(Object.keys(mirror.mirroredDocs))
  const nextIds = new Set(Object.keys(next))
  const removedDocs: string[] = []
  for (const id of prevIds) if (!nextIds.has(id)) removedDocs.push(id)

  // Upsert only the documents whose object identity actually changed.
  //
  // This used to push EVERY document unconditionally, which made the early
  // return below unreachable whenever at least one document existed — so a
  // single keystroke ran an IndexedDB transaction that re-put the entire canvas
  // corpus plus its whole version history. The store replaces a document's
  // object on every mutation, so identity is a sound "did this change" test.
  const docUpserts: CanvasDocumentRow[] = []
  for (const id of nextIds) {
    // Two identities to compare, not one: the document and its open proposal.
    // Accepting a hunk changes only the review, and a review that never
    // reached the row would be lost on reload with the document intact.
    if (mirror.mirroredDocs[id] === next[id] && mirror.mirroredReviews[id] === reviews[id]) continue
    docUpserts.push(docToRow(next[id], reviews[id]))
  }

  // Reconcile versions per document: only versions already tracked in
  // `mirroredVersionIdsByDoc` (loaded lazily or created in memory) can be
  // compared for deletion, so unloaded disk versions are never wiped.
  const nextVersionIdsByDoc = new Map<string, Set<string>>()
  const versionUpserts: CanvasVersionRow[] = []
  const removedVersionIds: string[] = []
  for (const id of nextIds) {
    const doc = next[id]
    const knownForDoc = mirror.mirroredVersionIdsByDoc.get(id)
    const seenForDoc = new Set<string>()
    for (const v of doc.versions ?? []) {
      seenForDoc.add(v.id)
      if (knownForDoc?.has(v.id)) continue
      versionUpserts.push(versionToRow(id, v))
    }
    if (knownForDoc) {
      for (const vid of knownForDoc) {
        if (!seenForDoc.has(vid)) removedVersionIds.push(vid)
      }
    }
    if (seenForDoc.size > 0) nextVersionIdsByDoc.set(id, seenForDoc)
  }

  if (
    removedDocs.length === 0 &&
    docUpserts.length === 0 &&
    versionUpserts.length === 0 &&
    removedVersionIds.length === 0
  ) {
    mirror.mirroredDocs = { ...next }
    mirror.mirroredReviews = { ...reviews }
    return
  }

  await db.transaction(
    "rw",
    db.canvasDocuments,
    db.canvasVersions,
    db.canvasComments,
    db.contextComments,
    db.canvasSessions,
    async () => {
      for (const id of removedDocs) await deleteCanvasSourceInTransaction(db, id)
      if (docUpserts.length > 0) await db.canvasDocuments.bulkPut(docUpserts)
      if (removedVersionIds.length > 0) await db.canvasVersions.bulkDelete(removedVersionIds)
      if (versionUpserts.length > 0) await db.canvasVersions.bulkPut(versionUpserts)
    }
  )

  for (const id of removedDocs) {
    mirror.loadedVersionDocIds.delete(id)
  }
  mirror.mirroredDocs = { ...next }
  mirror.mirroredVersionIdsByDoc = nextVersionIdsByDoc
  mirror.mirroredReviews = { ...reviews }
}

/**
 * Sync the comment-store map to the generalized `contextComments` table.
 * Guards against writing into a database this mirror was not built against,
 * and diffs by comment object identity so untouched comments are not
 * rewritten on every store change.
 */
async function syncComments(
  mirror: CanvasMirrorState,
  byDoc: Record<string, CanvasComment[]>
): Promise<void> {
  const db = getDb()
  // Rule 1 — same DB ownership guard as documents.
  if (mirror.mirroredDbName !== null && db.name !== mirror.mirroredDbName) return
  const seenComments = new Map<string, CanvasComment>()
  const upserts: ContextCommentRow[] = []
  for (const list of Object.values(byDoc)) {
    for (const c of list) {
      seenComments.set(c.id, c)
      if (mirror.mirroredComments.get(c.id) === c) continue
      upserts.push(contextCommentRowFromCanvas(commentToRow(c)))
    }
  }
  const removedIds: string[] = []
  for (const id of mirror.mirroredComments.keys()) {
    if (!seenComments.has(id)) removedIds.push(id)
  }
  if (upserts.length === 0 && removedIds.length === 0) return
  await db.transaction("rw", db.contextComments, async () => {
    if (removedIds.length > 0) await db.contextComments.bulkDelete(removedIds)
    if (upserts.length > 0) await db.contextComments.bulkPut(upserts)
  })
  mirror.mirroredComments = seenComments
}

/**
 * Seed the artifact-store from Dexie. On an ordinary boot this IS the
 * documents — the store no longer persists them — and it is also how a
 * backup import lands, since `applyBackupPackage` writes Dexie while the
 * store still holds its old state.
 *
 * Rows already in memory win: they are what the user is editing right
 * now. Versions and comments are bucketed back onto their parent documents.
 */
async function hydrateFromDexie(
  mirror: CanvasMirrorState,
  current: () => boolean,
  finishLoading: (previous?: CanvasChanges) => CanvasChanges | undefined
): Promise<void> {
  const db = getDb()
  mirror.mirroredDbName = db.name
  const previous = retainedWrites.get(db.name)
  const pending = previous ? await previous : undefined
  if (!current()) return
  // Versions are NOT bulk-loaded on boot: a workspace with dozens of documents
  // and auto-save snapshots would otherwise hydrate megabytes of untouched
  // history at startup. Instead, versions load lazily per document via
  // `loadCanvasDocumentVersions(documentId)` when opened or inspected.
  const [docRows, commentRows] = await Promise.all([
    db.canvasDocuments.toArray(),
    db.contextComments.where("resourceKind").equals("canvas-document").toArray(),
  ])
  if (!current()) return
  const retained = finishLoading(pending)
  if (!retained && docRows.length === 0 && commentRows.length === 0) return

  const memoryDocs = useArtifactStore.getState().canvasDocuments

  const docPatch: Record<string, CanvasDocument> = {}
  const reviewPatch: Record<string, CanvasPendingReview> = {}
  for (const row of docRows) {
    if (memoryDocs[row.id]) continue // memory wins
    docPatch[row.id] = rehydrateCanvasDocument({
      id: row.id,
      sessionId: row.sessionId ?? "",
      projectId: row.projectId,
      title: row.title,
      content: row.content,
      language: row.language,
      type: row.type,
      createdAt: new Date(row.createdAt),
      updatedAt: new Date(row.updatedAt),
      editorContext: row.editorContext,
      aiSuggestions: row.aiSuggestions,
      currentVersionId: row.currentVersionId,
      sourceArtifactId: row.sourceArtifactId,
      returnContext: row.returnContext,
      authoringOrigin: row.authoringOrigin,
      ...(row.createdBy ? { createdBy: row.createdBy } : {}),
      aiWorkbench: row.aiWorkbench,
      versions: [],
    } as CanvasDocument)
    if (row.pendingReview) {
      // The proposal goes back into `pendingReviews`, which is where the review
      // UI, the tools and the workflow nodes all read it from. Its dates come
      // back as strings from IndexedDB.
      reviewPatch[row.id] = {
        ...row.pendingReview,
        createdAt: new Date(row.pendingReview.createdAt),
      }
    }
  }
  // Prime only from disk. Applying unsaved edits afterwards makes the normal
  // first diff replay their upserts and explicit deletions.
  mirror.mirroredDocs = { ...docPatch }
  mirror.mirroredReviews = { ...reviewPatch }
  mirror.mirroredVersionIdsByDoc = new Map(retained?.removedVersions)
  for (const [id, doc] of retained?.documents ?? []) {
    const memory = memoryDocs[id]
    if (memory) {
      if (!doc?.versions?.length) continue
      const versions = new Map(doc.versions.map((version) => [version.id, version]))
      for (const version of memory.versions ?? []) versions.set(version.id, version)
      docPatch[id] = { ...memory, versions: [...versions.values()] }
    } else if (doc) docPatch[id] = doc
    else {
      delete docPatch[id]
      delete reviewPatch[id]
    }
  }
  for (const [id, review] of retained?.reviews ?? []) {
    if (!docPatch[id] && !memoryDocs[id]) continue
    if (review) reviewPatch[id] = review
    else delete reviewPatch[id]
  }
  if (Object.keys(docPatch).length > 0 || Object.keys(reviewPatch).length > 0) {
    useArtifactStore.setState((state) => ({
      canvasDocuments: { ...state.canvasDocuments, ...docPatch },
      // Memory wins, same rule as documents: a proposal made this session is
      // newer than one read off disk.
      pendingReviews: { ...reviewPatch, ...state.pendingReviews },
    }))
  }

  const commentMemory = useCommentStore.getState().comments
  const commentPatch: Record<string, CanvasComment[]> = {}
  const primedComments = new Map<string, CanvasComment>()
  for (const contextRow of commentRows) {
    const row = canvasCommentRowFromContext(contextRow)
    const docList = commentPatch[row.documentId] ?? [...(commentMemory[row.documentId] ?? [])]
    if (docList.find((c) => c.id === row.id)) continue
    const hydratedComment: CanvasComment = {
      ...row,
      createdAt: new Date(row.createdAt),
      updatedAt: row.updatedAt !== undefined ? new Date(row.updatedAt) : undefined,
      resolvedAt: row.resolvedAt !== undefined ? new Date(row.resolvedAt) : undefined,
    }
    primedComments.set(hydratedComment.id, hydratedComment)
    if (retained?.comments.has(row.id) || retained?.documents.get(row.documentId) === null) continue
    docList.push(hydratedComment)
    commentPatch[row.documentId] = docList
  }
  for (const comment of retained?.comments.values() ?? []) {
    if (!comment || retained?.documents.get(comment.documentId) === null) continue
    const list = commentPatch[comment.documentId] ?? [...(commentMemory[comment.documentId] ?? [])]
    if (!list.some((entry) => entry.id === comment.id)) list.push(comment)
    commentPatch[comment.documentId] = list
  }
  if (Object.keys(commentPatch).length > 0 && current()) {
    useCommentStore.setState((state) => ({
      comments: { ...state.comments, ...commentPatch },
    }))
  }
  mirror.mirroredComments = primedComments
}

/**
 * Start the bridge. Idempotent; subsequent calls are no-ops. Returns
 * a disposer that cancels the subscriptions if the caller wants to
 * scope the bridge to a specific lifecycle (tests).
 *
 * Watch for edits while reading, but only start writing after the complete
 * Dexie baseline is known. A partial store is never a list of deletions.
 */
export function startCanvasDexieBridge(): () => void {
  if (activeBridge || typeof window === "undefined") return () => {}

  const mirror = createEmptyMirrorState()
  let unsubDocs: () => void = () => {}
  let unsubComments: () => void = () => {}
  let unregisterFlusher: () => void = () => {}
  let disposed = false
  let releasedDatabase = false
  let hydrated = false
  let hydrationFailed = false
  let hydrationFailure: unknown

  let docTimer: ReturnType<typeof setTimeout> | null = null
  let docInFlight: Promise<void> | null = null
  let queuedDocs: CanvasSnapshot | null = null
  let docRetryDelay = DOCUMENT_SYNC_DEBOUNCE_MS
  let docWriteFailure: unknown

  let commentTimer: ReturnType<typeof setTimeout> | null = null
  let commentInFlight: Promise<void> | null = null
  let queuedComments: Record<string, CanvasComment[]> | null = null
  let commentRetryDelay = DOCUMENT_SYNC_DEBOUNCE_MS
  let commentWriteFailure: unknown

  const clearDocTimer = () => {
    if (docTimer !== null) clearTimeout(docTimer)
    docTimer = null
  }
  const clearCommentTimer = () => {
    if (commentTimer !== null) clearTimeout(commentTimer)
    commentTimer = null
  }

  const ownsMirroredDb = () => activeDatabaseName() === mirror.mirroredDbName

  // While a previous writer or the initial read is pending, only explicit
  // changes since attachment belong to this bridge. The rest may be stale.
  const current = () => !disposed && ownsMirroredDb()
  let loading: (CanvasSnapshot & { comments: Record<string, CanvasComment[]> }) | undefined = {
    docs: useArtifactStore.getState().canvasDocuments,
    reviews: useArtifactStore.getState().pendingReviews ?? {},
    comments: useCommentStore.getState().comments,
  }
  unsubDocs = useArtifactStore.subscribe((state) => {
    if (current()) queuedDocs = { docs: state.canvasDocuments, reviews: state.pendingReviews ?? {} }
  })
  unsubComments = useCommentStore.subscribe((state) => {
    if (current()) queuedComments = state.comments
  })
  const finishLoading = (previous?: CanvasChanges) => {
    unsubDocs()
    unsubComments()
    const initial = loading
    loading = undefined
    if (!initial || (!queuedDocs && !queuedComments)) return previous
    const baseline = createEmptyMirrorState()
    baseline.mirroredDocs = initial.docs
    baseline.mirroredReviews = initial.reviews
    if (queuedDocs) {
      for (const [id, doc] of Object.entries(initial.docs)) {
        if (doc.versions?.length && queuedDocs.docs[id] !== doc) {
          baseline.mirroredVersionIdsByDoc.set(id, new Set(doc.versions.map((v) => v.id)))
        }
      }
    }
    if (queuedComments) {
      for (const list of Object.values(initial.comments)) {
        for (const comment of list) baseline.mirroredComments.set(comment.id, comment)
      }
    }
    return retainChanges(baseline, queuedDocs, queuedComments, previous)
  }

  const drainDocuments = (): Promise<void> => {
    if (docInFlight) return docInFlight
    if (!queuedDocs) return Promise.resolve()
    const run = async () => {
      while (queuedDocs && !releasedDatabase && ownsMirroredDb()) {
        clearDocTimer()
        const snapshot = queuedDocs
        queuedDocs = null
        try {
          await syncDocumentsAndVersions(mirror, snapshot.docs, snapshot.reviews)
          docWriteFailure = undefined
          docRetryDelay = DOCUMENT_SYNC_DEBOUNCE_MS
        } catch (err) {
          queuedDocs ??= snapshot
          docWriteFailure = err
          loggers.canvas.warn("dexie-bridge document sync failed", { err: String(err) })
          if (!disposed && ownsMirroredDb()) {
            const delay = docRetryDelay
            docRetryDelay = Math.min(docRetryDelay * 2, MAX_RETRY_DELAY_MS)
            docTimer = setTimeout(() => {
              docTimer = null
              void drainDocuments()
            }, delay)
          }
          return
        }
      }
    }
    const write = run().finally(() => {
      docInFlight = null
    })
    docInFlight = write
    return write
  }

  const drainComments = (): Promise<void> => {
    if (commentInFlight) return commentInFlight
    if (!queuedComments) return Promise.resolve()
    const run = async () => {
      while (queuedComments && !releasedDatabase && ownsMirroredDb()) {
        clearCommentTimer()
        const snapshot = queuedComments
        queuedComments = null
        try {
          await syncComments(mirror, snapshot)
          commentWriteFailure = undefined
          commentRetryDelay = DOCUMENT_SYNC_DEBOUNCE_MS
        } catch (err) {
          queuedComments ??= snapshot
          commentWriteFailure = err
          loggers.canvas.warn("dexie-bridge comment sync failed", { err: String(err) })
          if (!disposed && ownsMirroredDb()) {
            const delay = commentRetryDelay
            commentRetryDelay = Math.min(commentRetryDelay * 2, MAX_RETRY_DELAY_MS)
            commentTimer = setTimeout(() => {
              commentTimer = null
              void drainComments()
            }, delay)
          }
          return
        }
      }
    }
    const write = run().finally(() => {
      commentInFlight = null
    })
    commentInFlight = write
    return write
  }

  const flushPending = () => {
    clearDocTimer()
    clearCommentTimer()
    if (queuedDocs) void drainDocuments()
    if (queuedComments) void drainComments()
  }

  const dispose = (shouldFlush: boolean) => {
    if (disposed) return
    disposed = true
    unregisterFlusher()
    clearDocTimer()
    clearCommentTimer()
    window.removeEventListener("pagehide", flushPending)
    unsubDocs()
    unsubComments()
    const database = mirror.mirroredDbName
    if (
      shouldFlush &&
      database &&
      (queuedDocs || queuedComments || docInFlight || commentInFlight)
    ) {
      // A late commit changes the baseline for a queued edit or deletion.
      releasedDatabase = !ownsMirroredDb()
      if (hydrated && !releasedDatabase) flushPending()
      const done = hydrated
        ? Promise.all([docInFlight, commentInFlight]).then(() =>
            retainChanges(mirror, queuedDocs, queuedComments)
          )
        : Promise.resolve(retainedWrites.get(database)).then(finishLoading)
      retainedWrites.set(database, done)
      void done.then((changes) => {
        if (changes?.documents.size || changes?.reviews.size || changes?.comments.size) return
        if (retainedWrites.get(database) === done) retainedWrites.delete(database)
      })
    } else {
      queuedDocs = null
      queuedComments = null
    }
    if (activeBridge === bridge) activeBridge = null
  }

  const pendingVersionLoads = new Map<string, Promise<CanvasDocumentVersion[]>>()
  let lastSeenDocsRef: Record<string, CanvasDocument> | null = null

  const loadVersions = (documentId: string): Promise<CanvasDocumentVersion[]> => {
    if (!documentId || disposed) return Promise.resolve([])
    const existing = pendingVersionLoads.get(documentId)
    if (existing) return existing
    const run = (async (): Promise<CanvasDocumentVersion[]> => {
      await hydrationPromise
      if (disposed || hydrationFailed || !ownsMirroredDb()) return []
      const existingDoc = useArtifactStore.getState().canvasDocuments[documentId]
      if (mirror.loadedVersionDocIds.has(documentId)) {
        return existingDoc?.versions ?? []
      }
      const knownBeforeRead = mirror.mirroredVersionIdsByDoc.get(documentId)
      const rows = await getDb().canvasVersions.where("documentId").equals(documentId).toArray()
      if (disposed || !ownsMirroredDb()) return []
      const currentDocs = useArtifactStore.getState().canvasDocuments
      const currentDoc = currentDocs[documentId]
      const pruned = new Set(knownBeforeRead)
      for (const version of currentDoc?.versions ?? []) pruned.delete(version.id)
      const diskVersions: CanvasDocumentVersion[] = rows
        .filter((row) => !pruned.has(row.id))
        .map((row) => ({
          id: row.id,
          content: row.content,
          title: row.title,
          createdAt: new Date(row.createdAt),
          description: row.description,
          isAutoSave: row.isAutoSave,
        }))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      mirror.loadedVersionDocIds.add(documentId)
      const known = new Set(mirror.mirroredVersionIdsByDoc.get(documentId) ?? [])
      for (const v of diskVersions) known.add(v.id)
      if (known.size > 0) mirror.mirroredVersionIdsByDoc.set(documentId, known)

      let merged: CanvasDocumentVersion[] = diskVersions
      if (currentDoc && diskVersions.length > 0) {
        const byId = new Map<string, CanvasDocumentVersion>()
        for (const v of diskVersions) byId.set(v.id, v)
        for (const v of currentDoc.versions ?? []) byId.set(v.id, v)
        merged = [...byId.values()].sort((a, b) => dateMs(a.createdAt) - dateMs(b.createdAt))
        const updatedDoc = { ...currentDoc, versions: merged }
        const wasPrimed = mirror.mirroredDocs[documentId] === currentDoc
        useArtifactStore.setState((state) => {
          const doc = state.canvasDocuments[documentId]
          if (!doc) return state
          const nextDoc = doc === currentDoc ? updatedDoc : { ...doc, versions: merged }
          const nextDocs = { ...state.canvasDocuments, [documentId]: nextDoc }
          if (wasPrimed && doc === currentDoc) {
            mirror.mirroredDocs[documentId] = nextDoc
          }
          if (lastSeenDocsRef === state.canvasDocuments && wasPrimed && doc === currentDoc) {
            lastSeenDocsRef = nextDocs
            if (queuedDocs || docInFlight) {
              queuedDocs = { docs: nextDocs, reviews: state.pendingReviews ?? {} }
            }
          }
          return { ...state, canvasDocuments: nextDocs }
        })
      }
      return merged
    })().finally(() => {
      pendingVersionLoads.delete(documentId)
    })
    pendingVersionLoads.set(documentId, run)
    return run
  }

  const bridge = {
    dispose: () => dispose(true),
    cancel: () => dispose(false),
    loadVersions,
  }
  activeBridge = bridge

  const hydrationPromise = hydrateFromDexie(mirror, current, finishLoading)
    .then(() => {
      if (!current()) return
      hydrated = true
      if (mirror.mirroredDbName) retainedWrites.delete(mirror.mirroredDbName)
      const initialState = useArtifactStore.getState()
      const initialDocs = initialState.canvasDocuments
      const initialReviews = initialState.pendingReviews ?? {}
      const initialComments = useCommentStore.getState().comments

      // Documents hydration did NOT seed — the ones that exist only in memory,
      // which on the first boot after persist v7 means the ones still coming
      // out of the old localStorage blob — reach Dexie here.
      queuedDocs = { docs: initialDocs, reviews: initialReviews }
      void drainDocuments()

      queuedComments = initialComments
      void drainComments()

      // The subscription is unselected — it fires on EVERY artifact-store write,
      // including the ones that only touch artifacts. Bail on identity before
      // doing any work, and coalesce a typing burst into one transaction.
      lastSeenDocsRef = initialDocs
      let lastSeenReviews = initialReviews
      let lastSeenComments = initialComments
      let lastActiveCanvasId = initialState.activeCanvasId ?? null
      if (lastActiveCanvasId && initialDocs[lastActiveCanvasId]) {
        void loadVersions(lastActiveCanvasId)
      }

      unsubDocs = useArtifactStore.subscribe((state) => {
        if (!current()) return
        const docs = state.canvasDocuments
        const reviews = state.pendingReviews ?? {}
        const nextActiveId = state.activeCanvasId ?? null
        if (nextActiveId && nextActiveId !== lastActiveCanvasId) {
          lastActiveCanvasId = nextActiveId
          if (state.canvasDocuments[nextActiveId]) void loadVersions(nextActiveId)
        } else if (!nextActiveId) {
          lastActiveCanvasId = null
        }
        if (docs === lastSeenDocsRef && reviews === lastSeenReviews) return
        lastSeenDocsRef = docs
        lastSeenReviews = reviews
        queuedDocs = { docs, reviews }
        clearDocTimer()
        docTimer = setTimeout(() => {
          docTimer = null
          void drainDocuments()
        }, DOCUMENT_SYNC_DEBOUNCE_MS)
      })

      window.addEventListener("pagehide", flushPending)

      unsubComments = useCommentStore.subscribe((state) => {
        if (state.comments === lastSeenComments || !current()) return
        lastSeenComments = state.comments
        queuedComments = state.comments
        clearCommentTimer()
        void drainComments()
      })
    })
    .catch((err) => {
      // Keep recording local edits for the next successful hydration. Never
      // treat this partial working copy as a committed mirror.
      hydrationFailed = true
      hydrationFailure = err
      // Rule 2 — see the module header. No mirror, no deletes. The `.catch`
      // used to sit BEFORE the `.then`, which swallowed the failure and started
      // the subscriptions anyway: a partial read then looked like "the user
      // deleted everything I did not see".
      loggers.canvas.warn("dexie-bridge hydration failed; mirror disabled", {
        err: String(err),
      })
    })

  unregisterFlusher = registerPendingAccountWriteFlusher(async (signal) => {
    await hydrationPromise
    if (signal.aborted || disposed) return
    if (hydrationFailed) {
      throw hydrationFailure ?? new Error("Canvas bridge hydration failed.")
    }
    if (!ownsMirroredDb()) return
    clearDocTimer()
    clearCommentTimer()
    await Promise.all([drainDocuments(), drainComments()])
    if (queuedDocs || queuedComments) {
      throw docWriteFailure ?? commentWriteFailure ?? new Error("Canvas writes remain pending.")
    }
  })

  return bridge.dispose
}
