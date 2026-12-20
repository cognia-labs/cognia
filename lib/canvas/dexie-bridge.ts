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
 *   2. **A failed hydration disables the mirror entirely.** Deletes are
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
import { getDb } from "@/lib/db/schema"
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
    db.contextComments,
    db.canvasSessions,
    async () => {
      for (const id of removedDocs) {
        await db.canvasVersions.where("documentId").equals(id).delete()
        await db.contextComments
          .where("[resourceKind+resourceId]")
          .equals(["canvas-document", id])
          .delete()
        await db.canvasSessions.where("documentId").equals(id).delete()
        await db.canvasDocuments.delete(id)
      }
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
async function hydrateFromDexie(mirror: CanvasMirrorState): Promise<void> {
  const db = getDb()
  // Versions are NOT bulk-loaded on boot: a workspace with dozens of documents
  // and auto-save snapshots would otherwise hydrate megabytes of untouched
  // history at startup. Instead, versions load lazily per document via
  // `loadCanvasDocumentVersions(documentId)` when opened or inspected.
  const [docRows, commentRows] = await Promise.all([
    db.canvasDocuments.toArray(),
    db.contextComments.where("resourceKind").equals("canvas-document").toArray(),
  ])
  // Stamped before the early return: rule 1 needs to know which database this
  // mirror belongs to even when that database turned out to be empty.
  mirror.mirroredDbName = db.name
  if (docRows.length === 0 && commentRows.length === 0) return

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
  if (Object.keys(docPatch).length > 0 || Object.keys(reviewPatch).length > 0) {
    useArtifactStore.setState((state) => ({
      canvasDocuments: { ...docPatch, ...state.canvasDocuments },
      // Memory wins, same rule as documents: a proposal made this session is
      // newer than one read off disk.
      pendingReviews: { ...reviewPatch, ...state.pendingReviews },
    }))
  }

  // Prime the mirror with exactly what was seeded, so the first sync does not
  // write back the rows it just read. Documents already in memory are
  // deliberately NOT primed: memory won the conflict, so the row on disk is
  // stale and the first sync has to overwrite it.
  mirror.mirroredDocs = { ...docPatch }
  mirror.mirroredReviews = { ...reviewPatch }
  mirror.mirroredVersionIdsByDoc = new Map()
  mirror.loadedVersionDocIds = new Set()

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
    docList.push(hydratedComment)
    primedComments.set(hydratedComment.id, hydratedComment)
    commentPatch[row.documentId] = docList
  }
  if (Object.keys(commentPatch).length > 0) {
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
 * Boot order: hydrate Dexie → memory FIRST, then start the
 * Zustand → Dexie subscriptions. If we subscribed first, the
 * setState calls during hydration would race the bridge and
 * potentially clobber Dexie rows we hadn't yet observed.
 */
export function startCanvasDexieBridge(): () => void {
  if (activeBridge || typeof window === "undefined") return () => {}

  const mirror = createEmptyMirrorState()
  let unsubDocs: () => void = () => {}
  let unsubComments: () => void = () => {}
  let unregisterFlusher: () => void = () => {}
  let disposed = false
  let hydrated = false
  let hydrationFailed = false
  let hydrationFailure: unknown

  let docTimer: ReturnType<typeof setTimeout> | null = null
  let docInFlight: Promise<void> | null = null
  let queuedDocs: {
    docs: Record<string, CanvasDocument>
    reviews: Record<string, CanvasPendingReview>
  } | null = null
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

  const ownsMirroredDb = () => {
    if (mirror.mirroredDbName === null) return true
    try {
      return getDb().name === mirror.mirroredDbName
    } catch {
      return false
    }
  }

  const drainDocuments = (): Promise<void> => {
    if (docInFlight) return docInFlight
    if (!queuedDocs) return Promise.resolve()
    const run = async () => {
      while (queuedDocs) {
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
      while (queuedComments) {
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
    if (shouldFlush && hydrated) {
      flushPending()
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
      const rows = await getDb().canvasVersions.where("documentId").equals(documentId).toArray()
      if (disposed || !ownsMirroredDb()) return []
      const diskVersions: CanvasDocumentVersion[] = rows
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
      const currentDocs = useArtifactStore.getState().canvasDocuments
      const currentDoc = currentDocs[documentId]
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

  const hydrationPromise = hydrateFromDexie(mirror)
    .then(() => {
      if (disposed) return
      hydrated = true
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
        if (disposed) return
        const nextActiveId = state.activeCanvasId ?? null
        if (nextActiveId && nextActiveId !== lastActiveCanvasId) {
          lastActiveCanvasId = nextActiveId
          if (state.canvasDocuments[nextActiveId]) void loadVersions(nextActiveId)
        } else if (!nextActiveId) {
          lastActiveCanvasId = null
        }
        const docs = state.canvasDocuments
        const reviews = state.pendingReviews ?? {}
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
        if (disposed) return
        if (state.comments === lastSeenComments) return
        lastSeenComments = state.comments
        queuedComments = state.comments
        clearCommentTimer()
        void drainComments()
      })
    })
    .catch((err) => {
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
