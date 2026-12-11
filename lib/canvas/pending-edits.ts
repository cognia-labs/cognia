/**
 * Edits an editor is still holding back, and a way to ask for them now.
 *
 * The Canvas editor commits keystrokes to the artifact store on a debounce, so
 * for a moment after typing the store is behind the buffer. Anything that
 * reads the store to decide what the document says (joining a collaboration
 * session is the case this exists for) would read the older text, and the
 * keystrokes in flight would then be cancelled by the store update that
 * follows: in neither copy.
 *
 * The editor lives in a sibling component, so it registers a flush here per
 * document and a reader calls `flushPendingCanvasEdits` first. The same shape
 * as `document-disposal.ts`. A flush that throws is logged and skipped: the
 * reader still gets the store as it is.
 */

import { loggers } from "@cognia/logging"

export type CanvasEditFlusher = () => void
export type CanvasExternalContentSyncer = (content: string) => void

const flushers = new Map<string, Set<CanvasEditFlusher>>()
const externalSyncers = new Map<string, Set<CanvasExternalContentSyncer>>()

/** Register a flush for one document. Returns the unregister. */
export function registerCanvasEditFlusher(
  documentId: string,
  flusher: CanvasEditFlusher
): () => void {
  const set = flushers.get(documentId) ?? new Set()
  set.add(flusher)
  flushers.set(documentId, set)
  return () => {
    const current = flushers.get(documentId)
    current?.delete(flusher)
    if (current && current.size === 0) flushers.delete(documentId)
  }
}

/** Commit whatever an editor is holding back for this document, synchronously. */
export function flushPendingCanvasEdits(documentId: string): void {
  const set = flushers.get(documentId)
  if (!set) return
  for (const flusher of [...set]) {
    try {
      flusher()
    } catch (error) {
      loggers.canvas.warn("canvas pending edit flush failed", {
        documentId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

/**
 * Register a listener that mirrors out-of-band store writes (review apply,
 * version restore, suggestion apply) back into an active collaborative `Y.Text`
 * without pulling Yjs into the artifact store bundle (A09).
 */
export function registerCanvasExternalContentSync(
  documentId: string,
  syncer: CanvasExternalContentSyncer
): () => void {
  const set = externalSyncers.get(documentId) ?? new Set()
  set.add(syncer)
  externalSyncers.set(documentId, set)
  return () => {
    const current = externalSyncers.get(documentId)
    current?.delete(syncer)
    if (current && current.size === 0) externalSyncers.delete(documentId)
  }
}

/** Propagate an authoritative store-side content replacement to active collaborative editors. */
export function syncCanvasExternalContent(documentId: string, content: string): void {
  const set = externalSyncers.get(documentId)
  if (!set) return
  for (const syncer of [...set]) {
    try {
      syncer(content)
    } catch (error) {
      loggers.canvas.warn("canvas external content sync failed", {
        documentId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
