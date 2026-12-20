/**
 * Dexie persistence for per-session composer drafts and staged attachments.
 *
 * Stores draft text, binary attachment bytes with quota eviction, cached text
 * extractions, upload resume state, citations, and outbound mobile sync intents.
 */

import { projectRemoteDocumentData } from "@/lib/chat/attachments/remote-document"
import type { RemoteDocumentProvenanceV1 } from "@/lib/docs-providers/document-provenance"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "./schema"
import { enqueueHostStateIntentIfAvailable } from "./mobile-outbound-queue"
import type { ChatTemplateBinding } from "@/lib/chat/template/binding"
import type { ContextRef } from "@/lib/chat/mentions/types"
import type { ContextSelectionRef } from "@cognia/plugin-contract/types/artifact/artifact"
import { contextSelectionVersion } from "@/lib/chat/mentions/selection-identity"
import type { VideoPreprocessSettings } from "@/lib/chat/attachments/video/settings"
import type { AttachmentExtractedContent } from "@cognia/agent-config-types/attachment"

/**
 * An attachment that was staged in the composer when a draft was saved.
 *
 * The binary IS persisted now: switching sessions used to destroy staged
 * attachments outright, leaving only a "you had these files" reminder and
 * forcing the user to re-attach them. `bytes` is the escape from that, and
 * `extractedText` rides along so a restored document does not have to be
 * re-parsed.
 *
 * Stored as a `Uint8Array` rather than a `Blob` deliberately: Blob-in-IndexedDB
 * has a history of lifetime quirks on WebKit (which is what the Tauri and
 * Capacitor shells run), and a typed array is the more portable payload.
 *
 * Both are optional. Rows written before this change — and rows whose binary
 * was evicted by {@link enforceDraftAttachmentQuota} — carry metadata only and
 * degrade to exactly the old reminder-chip behaviour.
 */
export interface DraftAttachmentMeta {
  name: string
  mediaType: string
  /** Real byte size. Previously derived from the URL and therefore always 0. */
  size: number
  /** The staged bytes. Absent once evicted, or for pre-existing rows. */
  bytes?: Uint8Array
  /** Cached extraction, so a restored document is not parsed a second time. */
  extractedText?: string
  extractedContent?: AttachmentExtractedContent
  ocrText?: string
  includeOcr?: boolean
  tokens?: number
  /**
   * How a staged video or animated GIF was set to be sampled. Its frames are
   * not stored — they are cheap to re-derive from `bytes` and large to keep —
   * so a restored draft re-runs the pipeline with these. Parsed with
   * `isVideoPreprocessSettings` on the way back in: the row may predate or
   * postdate this build.
   */
  videoSettings?: VideoPreprocessSettings
  /**
   * SHA-256 of the staged bytes, lowercase hex.
   *
   * Computed once at staging time and carried so a resumed upload does not
   * re-hash a 10 MB file on a phone just to learn the key the Host already
   * knows it by.
   */
  hash?: string
  /**
   * The Host-side upload this file is (or was) being transferred through, and
   * how much of it landed.
   *
   * Kept on the draft rather than in an upload table of its own: the draft is
   * already the record of "what is staged in this composer", already survives
   * an app restart, and is already dropped when the target database goes. A
   * parallel table would be a second thing to keep in step with it, and the
   * two would disagree exactly when a restart interrupted a send.
   */
  uploadId?: string
  uploadedBytes?: number
  /**
   * What this attachment cites: a remote document picked with `@lark:` /
   * `@google:` names the document it was fetched from. Restored with the file
   * so switching conversations and back does not silently uncite a document
   * that is still staged. See `lib/chat/mentions/attachment-citations.ts`.
   *
   * Local only, like `bytes`: the Host projection carries names and sizes.
   */
  citation?: ContextRef
  remoteDocument?: RemoteDocumentProvenanceV1
}

/**
 * Ceiling for persisted draft attachment binaries and extracted caches combined.
 *
 * Six attachments × 10 MB × N sessions is unbounded, and blowing the IndexedDB
 * quota on iOS gets the WHOLE database evicted by the system — conversation
 * history included. A global cap with LRU eviction keeps the failure mode
 * proportionate: the oldest session loses its binaries (and falls back to the
 * reminder chips), prioritizing the newest, and never the message log.
 */
export const DRAFT_ATTACHMENT_QUOTA_BYTES = 150 * 1024 * 1024

/**
 * The draft of the welcome composer, which has no conversation yet.
 *
 * Device-local: there is no Host session for it to project into, so it never
 * leaves this database. A first message sent from the welcome composer clears
 * it, like any other draft it sends.
 */
export const HOME_COMPOSER_DRAFT_KEY = "composer:home"

function isLocalOnlyDraft(sessionId: string): boolean {
  return sessionId === HOME_COMPOSER_DRAFT_KEY
}

export interface ChatDraftRow {
  sessionId: string
  text: string
  updatedAt: number
  /** Metadata for attachments staged when the draft was saved. Optional so
   * text-only rows stay text-only. */
  attachments?: DraftAttachmentMeta[]
  /** Shared-state revision: local saves continue it, Host snapshots set it. */
  revision?: number
  /** Last attached client that authored the shared draft projection. */
  originClientId?: string
  /** Wire-safe metadata only; attachment bytes remain device-local. */
  attachmentRefs?: Array<{ name: string; mediaType: string; size: number; hash?: string }>
  /**
   * The template this draft was inserted from, and what its `{{parameters}}`
   * are set to.
   *
   * Values cannot live in `text` — the chip overlay is a character-for-character
   * mirror of the textarea, so a pill can only paint the token it covers. They
   * ride the draft row instead, which is what makes a reload restore a
   * half-filled template exactly.
   *
   * DEVICE-LOCAL for now: `draft.replace` carries `text` and `attachments`
   * only, so a draft that reaches another device arrives with its tokens but
   * without their values. That degrades safely rather than silently — the
   * receiving composer reads the tokens straight out of the text, finds nothing
   * bound, and refuses to send rather than shipping a literal `{{module}}` to
   * the model.
   */
  templateBinding?: ChatTemplateBinding
  /**
   * Short label → the full URL it stands in for, for links this draft folded
   * (`lib/chat/link-fold.ts`).
   *
   * Same reason as `templateBinding` above: the composer's text holds the SHORT
   * form, so the URL has nowhere to live inside `text`. Losing this map would
   * not lose the draft — it would send `svenstaro/genact` as literal prose
   * where the user wrote a link, which is the one outcome worth a column.
   *
   * DEVICE-LOCAL, like `templateBinding`: `draft.replace` carries text and
   * attachments only. A draft that reaches another device arrives with its
   * labels unfolded into plain words, which reads oddly but never lies about
   * where a link pointed.
   */
  foldedLinks?: Record<string, string>
  /**
   * The context chips staged beside the text — `@memory:`/`@chat:`/`@msg:`
   * picks, file excerpts, artifact ranges.
   *
   * Each ref carries its own snapshot, fingerprint and `stale` marker, so a
   * restored draft re-stages the chip exactly as it was captured; staleness is
   * re-checked on hydrate and on send, never re-frozen silently.
   *
   * DEVICE-LOCAL, like `templateBinding` and `foldedLinks`: `draft.replace`
   * carries text and attachments only, so a draft projected to another device
   * arrives without its chips rather than with chips whose snapshots never
   * crossed the wire.
   */
  contextSelections?: ContextSelectionRef[]
  /**
   * `[Pasted N lines #k]` placeholder → the body it folds
   * (`lib/paste-collapse`).
   *
   * The text holds only the placeholder, so without this a restored draft
   * came back with a reminder to paste again and a placeholder the send
   * shipped as literal prose. DEVICE-LOCAL, like `foldedLinks`.
   */
  pastedBlocks?: Record<string, string>
}

export interface SetDraftOptions {
  /** A handoff may release its source only after the draft and its bytes are durable. */
  requireStored?: boolean
  /**
   * Template binding to store with the draft.
   *
   * Three-way on purpose: omit to PRESERVE whatever the row already holds,
   * pass a binding to replace it, pass `null` to clear it. Preserve has to be
   * the default because the composer's persist effect fires on every keystroke
   * with text and attachments only — anything else would erase the parameter
   * values the moment the user typed a character.
   */
  templateBinding?: ChatTemplateBinding | null
  /**
   * Folded-link map to store. Three-way like `templateBinding`: omit to
   * PRESERVE, pass a map to replace, pass `null` to clear.
   */
  foldedLinks?: Record<string, string> | null
  /**
   * Context selections to store. Three-way like `templateBinding`: omit to
   * PRESERVE, pass a list to replace, pass `null` to clear.
   */
  contextSelections?: ContextSelectionRef[] | null
  /**
   * Folded-paste bodies to store. Three-way like `templateBinding`: omit to
   * PRESERVE, pass a map to replace, pass `null` to clear.
   */
  pastedBlocks?: Record<string, string> | null
}

// ── Ordering ──────────────────────────────────────────────────────────────
//
// Every write of one draft — a save, a debounced save, a clear, a settle — runs
// in the order it was CALLED, one at a time, in the database partition that was
// active when it was called.
//
// A save awaits the Host enqueue before its transaction, so without a lane a
// clear called later could commit first and the older save would then write
// the cleared draft back (and queue it for the Host after the clear). A
// debounced save fires 500 ms after the edit, by which time the user may have
// switched account or runtime target: it must land in the partition the edit
// was made in, or nowhere. Keys carry the database name for the same reason —
// two partitions can hold a conversation with the same id.

function draftKey(databaseName: string, sessionId: string): string {
  return `${databaseName}\u0000${sessionId}`
}

const writeLanes = new Map<string, Promise<void>>()

function runInLane<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = writeLanes.get(key) ?? Promise.resolve()
  const run = previous.then(work)
  const tail = run.then(
    () => undefined,
    () => undefined
  )
  writeLanes.set(key, tail)
  void tail.then(() => {
    if (writeLanes.get(key) === tail) writeLanes.delete(key)
  })
  return run
}

interface PendingSave {
  timer: ReturnType<typeof setTimeout>
  /** Runs the save now, in its lane. */
  fire: () => Promise<void>
}

const pendingSaves = new Map<string, PendingSave>()

/**
 * Writes fired by {@link setDraftDebounced}, so callers (and tests) can await
 * the flush instead of guessing how many microtasks the write takes.
 */
const debouncedWrites = new Set<Promise<void>>()

function trackDebouncedWrite(write: Promise<void>): void {
  debouncedWrites.add(write)
  void write.finally(() => debouncedWrites.delete(write))
}

/** Drop a debounced save that has not fired: a later direct write supersedes it. */
function cancelPendingSave(key: string): void {
  const pending = pendingSaves.get(key)
  if (!pending) return
  clearTimeout(pending.timer)
  pendingSaves.delete(key)
}

/** Fire a debounced save that has not fired yet, so a read sees it. */
function firePendingSave(key: string): void {
  const pending = pendingSaves.get(key)
  if (!pending) return
  clearTimeout(pending.timer)
  pendingSaves.delete(key)
  trackDebouncedWrite(pending.fire())
}

/**
 * The stored draft, after every write of it called before this read.
 *
 * A debounced save still waiting for its timer is fired first. Reading around
 * it handed the composer the older stored text, and the composer's next save
 * then replaced the pending newer one with it (A → B → A inside 500 ms).
 */
export async function getDraft(sessionId: string): Promise<ChatDraftRow | null> {
  const scope = captureDatabaseScope()
  const key = draftKey(scope.databaseName, sessionId)
  firePendingSave(key)
  await (writeLanes.get(key) ?? Promise.resolve())
  scope.assertActive()
  const row = await getDb().chatDrafts.get(sessionId)
  return row ? projectRemoteDocumentData(row, true) : null
}

export function setDraft(
  sessionId: string,
  text: string,
  attachments: DraftAttachmentMeta[] = [],
  options: SetDraftOptions = {}
): Promise<void> {
  const scope = captureDatabaseScope()
  const key = draftKey(scope.databaseName, sessionId)
  // Called after the edit a pending debounced save captured, so it wins.
  cancelPendingSave(key)
  return runInLane(key, () => writeDraft(scope, sessionId, text, attachments, options))
}

async function writeDraft(
  scope: DatabaseScopeSnapshot,
  sessionId: string,
  text: string,
  attachments: DraftAttachmentMeta[],
  options: SetDraftOptions
): Promise<void> {
  // The partition this draft was edited in is gone (account or target
  // switch, lock): the active one is somebody else's, never a fallback.
  if (options.requireStored) scope.assertActive()
  else if (!scope.isActive()) return
  const hostStateRow = isLocalOnlyDraft(sessionId)
    ? null
    : await enqueueHostStateIntentIfAvailable({
        sessionId,
        action: {
          kind: "draft.replace",
          text,
          // The content hash rides the wire so a projection can tell two
          // same-named, same-sized files apart (`host-state-service`).
          attachments: attachments.map(({ name, mediaType, size, hash }) => ({
            name,
            mediaType,
            size,
            ...(hash ? { hash } : {}),
          })),
        },
      })
  if (options.requireStored) scope.assertActive()
  else if (!scope.isActive()) return
  const db = getDb()
  // `undefined`: nothing written (a known-deleted session). `null`: the row was
  // deleted. Otherwise the attachments the committed row now holds.
  let committed: readonly DraftAttachmentMeta[] | null | undefined
  // Local saves and Host snapshots share one `revision` field, so a local write
  // continues the row's own sequence — deriving it from a wall clock (or from
  // a module-global that never observes the Host's writes) lets a local
  // edit land *below* what the Host already published, which regresses the
  // channel and makes the next broadcast reuse a revision. The transaction
  // serializes revision allocation across tabs and orders saves with deletes.
  await db.transaction("rw", db.sessions, db.syncTombstones, db.chatDrafts, async () => {
    // Some callers seed a draft before their optimistic session is persisted.
    // Reject only a known deletion, while allowing an explicitly recreated row.
    if (
      (await db.sessions.where("id").equals(sessionId).count()) === 0 &&
      (await db.syncTombstones.get(["sessions", sessionId]))
    ) {
      if (options.requireStored) throw new Error("Draft conversation was deleted")
      committed = undefined
      return false
    }
    const previous = await db.chatDrafts.get(sessionId)
    // Omitted means keep; `null` means clear. See `SetDraftOptions`.
    const templateBinding =
      options.templateBinding === undefined ? previous?.templateBinding : options.templateBinding
    const foldedLinks =
      options.foldedLinks === undefined ? previous?.foldedLinks : options.foldedLinks
    const contextSelections =
      options.contextSelections === undefined
        ? previous?.contextSelections
        : (options.contextSelections ?? undefined)
    const pastedBlocks =
      options.pastedBlocks === undefined ? previous?.pastedBlocks : options.pastedBlocks
    // A draft is empty only when the text, the attachment list AND the staged
    // context chips are all empty — a staged image or a `@chat:` pick with
    // no typed words is still worth restoring. Resolved inside the
    // transaction so the "preserve" read of `previous` cannot race a
    // concurrent save.
    if (text.length === 0 && attachments.length === 0 && !contextSelections?.length) {
      await db.chatDrafts.delete(sessionId)
      committed = null
      return false
    }
    const revision = (previous?.revision ?? 0) + 1
    const row: ChatDraftRow = {
      sessionId,
      text,
      updatedAt: Date.now(),
      revision,
      ...(templateBinding ? { templateBinding } : {}),
      ...(foldedLinks && Object.keys(foldedLinks).length > 0 ? { foldedLinks } : {}),
      ...(contextSelections && contextSelections.length > 0 ? { contextSelections } : {}),
      ...(pastedBlocks && Object.keys(pastedBlocks).length > 0 ? { pastedBlocks } : {}),
      ...(hostStateRow?.clientId ? { originClientId: hostStateRow.clientId } : {}),
      // The content hash rides along so a draft restored after a restart can
      // rejoin its upload instead of re-hashing and re-sending the file.
      attachmentRefs: attachments.map(({ name, mediaType, size, hash }) => ({
        name,
        mediaType,
        size,
        ...(hash ? { hash } : {}),
      })),
      ...(attachments.length > 0 ? { attachments } : {}),
    }
    if (attachments.some((a) => attachmentCacheBytes(a) > 0)) {
      await reserveDraftQuota(db.chatDrafts, row)
      if (
        options.requireStored &&
        attachments.some((a, i) => a.bytes && !row.attachments?.[i]?.bytes)
      ) {
        throw new Error("Draft attachment quota exceeded")
      }
    }
    await db.chatDrafts.put(row)
    committed = row.attachments ?? []
    return true
  })
  // Dexie resolves the transaction only once IndexedDB reports it complete.
  if (committed !== undefined) publishDraftCommitted(scope.databaseName, sessionId, committed)
}

/** The stored draft of one conversation, as a write of this module left it. */
export interface DraftCommittedEvent {
  databaseName: string
  sessionId: string
  /** The committed row's attachments, or `null` when the row was deleted. */
  attachments: readonly DraftAttachmentMeta[] | null
}

const committedListeners = new Set<(event: DraftCommittedEvent) => void>()

function publishDraftCommitted(
  databaseName: string,
  sessionId: string,
  attachments: readonly DraftAttachmentMeta[] | null
): void {
  const event: DraftCommittedEvent = { databaseName, sessionId, attachments }
  for (const listener of [...committedListeners]) listener(event)
}

/** Hear about every draft write this module committed (after the transaction completed). */
export function onDraftCommitted(listener: (event: DraftCommittedEvent) => void): () => void {
  committedListeners.add(listener)
  return () => {
    committedListeners.delete(listener)
  }
}

/**
 * Resolve `true` once the stored draft of `sessionId` (in the partition active
 * now) holds every named attachment WITH its bytes, or once those attachments
 * left the draft after being stored (sent, or removed by the user). Resolve
 * `false` when `signal` aborts first and the stored row, after any pending
 * debounced save landed, still does not hold them.
 *
 * For an acknowledgement that must not outrun persistence: a restored camera
 * receipt is dropped only after this resolves `true`, so a process killed in
 * between restores the photo from the draft instead of losing it, and a
 * composer that went away before saving leaves the receipt for its next mount.
 * Call it synchronously after staging (before the composer can save), so no
 * commit can slip past before the subscription exists.
 */
export function waitForDraftAttachments(
  sessionId: string,
  names: readonly string[],
  signal: AbortSignal
): Promise<boolean> {
  const scope = captureDatabaseScope()
  const key = draftKey(scope.databaseName, sessionId)
  const required = new Map<string, number>()
  for (const name of names) required.set(name, (required.get(name) ?? 0) + 1)
  const stored = new Set<string>()
  const settledBy = (attachments: readonly DraftAttachmentMeta[] | null): boolean => {
    if (attachments === null) return stored.size > 0
    const present = new Map<string, number>()
    const durable = new Map<string, number>()
    for (const attachment of attachments) {
      if (!required.has(attachment.name)) continue
      present.set(attachment.name, (present.get(attachment.name) ?? 0) + 1)
      // Same presence test the quota and restore paths use for a cached binary.
      if (attachment.bytes) durable.set(attachment.name, (durable.get(attachment.name) ?? 0) + 1)
      stored.add(attachment.name)
    }
    return [...required].every(
      ([name, count]) =>
        (durable.get(name) ?? 0) >= count || (stored.has(name) && !present.has(name))
    )
  }
  if (required.size === 0) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let done = false
    const finish = (value: boolean) => {
      if (done) return
      done = true
      unsubscribe()
      signal.removeEventListener("abort", onAbort)
      resolve(value)
    }
    const unsubscribe = onDraftCommitted((event) => {
      if (done || event.databaseName !== scope.databaseName || event.sessionId !== sessionId) return
      if (settledBy(event.attachments)) finish(true)
    })
    const onAbort = () => {
      if (done) return
      // The composer is gone, but a save it scheduled still lands on its own
      // timer. Fire it now and judge the row it leaves.
      void (async () => {
        if (!scope.isActive()) return finish(false)
        firePendingSave(key)
        await (writeLanes.get(key) ?? Promise.resolve())
        if (done) return
        if (!scope.isActive()) return finish(false)
        const row = await getDb().chatDrafts.get(sessionId)
        finish(settledBy(row ? (row.attachments ?? []) : null))
      })().catch(() => finish(false))
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
}

export function clearDraft(
  sessionId: string,
  options: { hostAlreadyCleared?: boolean } = {}
): Promise<void> {
  const scope = captureDatabaseScope()
  const key = draftKey(scope.databaseName, sessionId)
  // A debounced save captured an edit made before this clear; firing later it
  // would re-create the row right after the delete (e.g. on clear-after-send),
  // and the sent text would reappear the next time the session is opened.
  cancelPendingSave(key)
  return runInLane(key, async () => {
    if (!scope.isActive()) return
    if (!options.hostAlreadyCleared && !isLocalOnlyDraft(sessionId)) {
      await enqueueHostStateIntentIfAvailable({
        sessionId,
        action: { kind: "draft.replace", text: "", attachments: [] },
      })
      if (!scope.isActive()) return
    }
    await getDb().chatDrafts.delete(sessionId)
    publishDraftCommitted(scope.databaseName, sessionId, null)
  })
}

/** An attachment a send took, as the draft row describes it. */
export interface SentDraftAttachment {
  name: string
  mediaType: string
  /** Compared when both sides know it. */
  size?: number
  /** Compared when both sides know it. */
  hash?: string
}

export interface SentDraftContent {
  /** The text the send took; settled only when the row still holds exactly it. */
  text: string
  attachments: readonly SentDraftAttachment[]
  /**
   * The context chips the send took. Each one leaves the row once, matched by
   * version (`contextSelectionVersion`), so a chip re-picked or widened after
   * the send was taken stays for the next message.
   */
  contextSelections?: readonly ContextSelectionRef[]
}

function sameAttachment(stored: DraftAttachmentMeta, sent: SentDraftAttachment): boolean {
  if (stored.name !== sent.name || stored.mediaType !== sent.mediaType) return false
  if (stored.hash && sent.hash) return stored.hash === sent.hash
  if (sent.size !== undefined && Number.isFinite(stored.size) && stored.size > 0) {
    return stored.size === sent.size
  }
  return true
}

/** The context selections of `stored` none of `sent` accounts for, each match used once. */
function selectionsWithoutSent(
  stored: readonly ContextSelectionRef[],
  sent: readonly ContextSelectionRef[]
): ContextSelectionRef[] {
  const remaining = sent.map(contextSelectionVersion)
  return stored.filter((selection) => {
    const at = remaining.indexOf(contextSelectionVersion(selection))
    if (at < 0) return true
    remaining.splice(at, 1)
    return false
  })
}

/** The attachments of `stored` none of `sent` accounts for, each match used once. */
function withoutSent(
  stored: readonly DraftAttachmentMeta[],
  sent: readonly SentDraftAttachment[]
): DraftAttachmentMeta[] {
  const remaining = [...sent]
  return stored.filter((attachment) => {
    const at = remaining.findIndex((candidate) => sameAttachment(attachment, candidate))
    if (at < 0) return true
    remaining.splice(at, 1)
    return false
  })
}

export interface DraftSettledEvent {
  databaseName: string
  sessionId: string
  sent: SentDraftContent
}

const settledListeners = new Set<(event: DraftSettledEvent) => void>()

/**
 * Hear about sends that settled a draft. A composer mounted again while an
 * older instance's send was in flight restored the outgoing text; it drops
 * exactly what was sent when this fires, and keeps everything typed since.
 */
export function onDraftSettled(listener: (event: DraftSettledEvent) => void): () => void {
  settledListeners.add(listener)
  return () => {
    settledListeners.delete(listener)
  }
}

/**
 * Remove from the stored draft what a confirmed send took, and nothing else.
 *
 * A send can finish after its composer moved on: the user went to another
 * conversation, or left and reopened this one and wrote a new draft. Clearing
 * the whole row then deleted that newer draft, and leaving the row alone
 * brought the sent files back the next time the conversation was opened. The
 * text is cleared only while the row still holds exactly the sent text; the
 * sent attachments are taken out one for one; whatever is left stays.
 */
export function settleSentDraft(
  sessionId: string,
  sent: SentDraftContent,
  options: { hostAlreadyCleared?: boolean } = {}
): Promise<void> {
  const scope = captureDatabaseScope()
  const key = draftKey(scope.databaseName, sessionId)
  // A pending save holds edits made after the send was taken; it lands first
  // so the comparison below sees them.
  firePendingSave(key)
  return runInLane(key, async () => {
    if (!scope.isActive()) return
    const row = await getDb().chatDrafts.get(sessionId)
    if (row) {
      const text = row.text === sent.text ? "" : row.text
      const attachments = withoutSent(row.attachments ?? [], sent.attachments)
      const storedSelections = row.contextSelections ?? []
      const contextSelections = selectionsWithoutSent(
        storedSelections,
        sent.contextSelections ?? []
      )
      const unchanged =
        text === row.text &&
        attachments.length === (row.attachments?.length ?? 0) &&
        contextSelections.length === storedSelections.length
      if (!unchanged) {
        if (text.length === 0 && attachments.length === 0 && contextSelections.length === 0) {
          if (!options.hostAlreadyCleared && !isLocalOnlyDraft(sessionId)) {
            await enqueueHostStateIntentIfAvailable({
              sessionId,
              action: { kind: "draft.replace", text: "", attachments: [] },
            })
            if (!scope.isActive()) return
          }
          await getDb().chatDrafts.delete(sessionId)
          publishDraftCommitted(scope.databaseName, sessionId, null)
        } else {
          await writeDraft(scope, sessionId, text, attachments, {
            ...(contextSelections.length !== storedSelections.length
              ? { contextSelections: contextSelections.length > 0 ? contextSelections : null }
              : {}),
          })
        }
      }
    }
    if (!scope.isActive()) return
    const event: DraftSettledEvent = { databaseName: scope.databaseName, sessionId, sent }
    for (const listener of settledListeners) listener(event)
  })
}

/**
 * Conservative UTF-16 storage accounting without making a second serialized
 * copy of potentially large extracted text. Extraction metadata is JSON data.
 */
function extractedValueBytes(value: unknown): number {
  if (typeof value === "string") return value.length * 2
  if (typeof value === "number") return 8
  if (typeof value === "boolean") return 4
  if (!value || typeof value !== "object") return 0
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + extractedValueBytes(item), 0)
  return Object.entries(value).reduce(
    (sum, [key, item]) => sum + key.length * 2 + extractedValueBytes(item),
    0
  )
}

function attachmentCacheBytes(attachment: DraftAttachmentMeta): number {
  // The declared source size remains a conservative fallback for old snapshot
  // readers, but an understated size cannot hide the actual typed-array bytes.
  const binaryBytes = attachment.bytes
    ? Math.max(
        attachment.bytes.byteLength || 0,
        Number.isFinite(attachment.size) ? attachment.size : 0
      )
    : 0
  return (
    binaryBytes +
    extractedValueBytes(attachment.extractedText) +
    extractedValueBytes(attachment.ocrText) +
    extractedValueBytes(attachment.extractedContent)
  )
}

/**
 * Allocate the quota newest-first. Read only the indexed keys up front so the
 * sweep never holds a second copy of the incoming files or all other drafts.
 * When an attachment overflows the budget it and all older caches are evicted.
 * The caller persists the incoming row once, in the same transaction.
 */
async function reserveDraftQuota(
  table: ReturnType<typeof getDb>["chatDrafts"],
  incoming?: ChatDraftRow,
  keepSessionId?: string
): Promise<void> {
  let remaining = DRAFT_ATTACHMENT_QUOTA_BYTES
  const retain = (row: ChatDraftRow) => {
    const attachments = row.attachments
    if (!attachments) return false
    let kept: DraftAttachmentMeta[] | undefined
    for (let i = attachments.length - 1; i >= 0; i--) {
      const attachment = attachments[i]!
      const cost = attachmentCacheBytes(attachment)
      if (cost <= remaining) {
        remaining -= cost
        continue
      }
      remaining = 0
      const {
        bytes: _bytes,
        extractedText: _text,
        extractedContent: _content,
        ocrText: _ocr,
        includeOcr: _includeOcr,
        tokens: _tokens,
        ...reminder
      } = attachment
      kept ??= attachments.slice()
      kept[i] = reminder
    }
    if (kept) row.attachments = kept
    return Boolean(kept)
  }
  if (incoming) retain(incoming)
  const ids = await table.orderBy("updatedAt").reverse().primaryKeys()
  if (keepSessionId) {
    const index = ids.indexOf(keepSessionId)
    if (index > 0) {
      ids.splice(index, 1)
      ids.unshift(keepSessionId)
    }
  }
  for (const id of ids) {
    if (id === incoming?.sessionId) continue
    const row = await table.get(id)
    if (row && retain(row)) await table.put(row)
  }
}

export async function enforceDraftAttachmentQuota(keepSessionId?: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.chatDrafts, () =>
    reserveDraftQuota(db.chatDrafts, undefined, keepSessionId)
  )
}

export interface DebouncedDraftOptions extends SetDraftOptions {
  /**
   * Told when this save fails to reach storage. Not called for a save dropped
   * because its database partition is no longer active: that one was never
   * owed to the partition the user is in now.
   */
  onError?: (error: unknown) => void
}

/**
 * Save after `delayMs`, replacing any save of the same draft still waiting.
 *
 * Pinned to the database partition active NOW: a save that fires after an
 * account or runtime-target switch is dropped instead of landing in the
 * partition that happens to be active then.
 */
export function setDraftDebounced(
  sessionId: string,
  text: string,
  attachments: DraftAttachmentMeta[] = [],
  delayMs = 500,
  options: DebouncedDraftOptions = {}
): void {
  const scope = captureDatabaseScope()
  const key = draftKey(scope.databaseName, sessionId)
  cancelPendingSave(key)
  const { onError, ...saveOptions } = options
  const fire = () =>
    runInLane(key, () => writeDraft(scope, sessionId, text, attachments, saveOptions)).catch(
      (error: unknown) => {
        if (scope.isActive()) onError?.(error)
      }
    )
  const timer = setTimeout(() => {
    if (pendingSaves.get(key)?.timer !== timer) return
    pendingSaves.delete(key)
    trackDebouncedWrite(fire())
  }, delayMs)
  pendingSaves.set(key, { timer, fire })
}

/** Count scheduled or in-flight debounced composer draft saves not yet persisted. */
export function countPendingChatDraftWrites(): number {
  return pendingSaves.size + debouncedWrites.size
}

/** Fire every scheduled debounced draft save immediately and await completion. */
export async function flushAllPendingDrafts(): Promise<void> {
  const scheduled = [...pendingSaves.entries()]
  for (const [key, entry] of scheduled) {
    clearTimeout(entry.timer)
    pendingSaves.delete(key)
    trackDebouncedWrite(entry.fire())
  }
  await flushDebouncedDraftWrites()
}

/** Resolves once every already-fired debounced write has hit Dexie. */
export async function flushDebouncedDraftWrites(): Promise<void> {
  while (debouncedWrites.size > 0) {
    await Promise.all([...debouncedWrites])
  }
}
