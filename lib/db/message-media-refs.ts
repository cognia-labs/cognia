import Dexie from "dexie"

import { isMediaClaimed, MEDIA_CLAIM_GRACE_MS, parseMediaRef } from "./message-media"
import { getDb } from "./schema"
import type { SessionAsset } from "./session-assets"
import { uniqueIndexKeys } from "./unique-keys"

/** Reserved ledger owners are never chat message ids. */
export const SESSION_ASSET_OWNER_PREFIX = "session-asset:"
/**
 * Files page owner (ADR-0200): `library:<itemKey>` pins a kept item's bytes,
 * `library:upload:<assetId>` owns a file uploaded straight into Files.
 */
export const LIBRARY_OWNER_PREFIX = "library:"
/**
 * Session id carried by every `library:` ref row. Session ids never contain
 * ":", so no real session matches it: session deletion, the project cascade
 * and `[sessionId+hash]` authorization all leave these rows alone, while media
 * GC — which only counts rows by hash — sees the bytes as referenced.
 */
export const LIBRARY_REF_SESSION_ID = "library:files"
/**
 * Twin document source owner: `twin-source:<sourceId>` holds the original
 * file a Digital Twin source was imported from, so it can be parsed again.
 */
export const TWIN_SOURCE_OWNER_PREFIX = "twin-source:"
/** Session id carried by every `twin-source:` ref row; like the library's, never a session. */
export const TWIN_SOURCE_REF_SESSION_ID = "twin:sources"

export interface MessageMediaRefRow {
  messageId: string
  sessionId: string
  hash: string
  /** Session-owned sources survive message replacement and transcript clearing. */
  sessionAsset?: SessionAsset
}

export function isLibraryMediaRef(row: Pick<MessageMediaRefRow, "messageId">): boolean {
  return row.messageId.startsWith(LIBRARY_OWNER_PREFIX)
}

export function isTwinSourceMediaRef(row: Pick<MessageMediaRefRow, "messageId">): boolean {
  return row.messageId.startsWith(TWIN_SOURCE_OWNER_PREFIX)
}

/**
 * Whether a ref row's `sessionId` is a conversation. The Files page and Twin
 * owners carry sentinel session ids no session has; a walk over refs that
 * groups media by conversation skips them.
 */
export function isConversationRefSession(sessionId: string): boolean {
  return sessionId !== LIBRARY_REF_SESSION_ID && sessionId !== TWIN_SOURCE_REF_SESSION_ID
}

export function isMessageOwnedMediaRef(row: MessageMediaRefRow): boolean {
  return row.sessionAsset === undefined && !isLibraryMediaRef(row) && !isTwinSourceMediaRef(row)
}

function isToolPartRecord(record: Record<string, unknown>): boolean {
  const type = typeof record.type === "string" ? record.type : ""
  return type.startsWith("tool-") || type === "dynamic-tool"
}

function isFailedOrPendingToolPart(record: Record<string, unknown>): boolean {
  if (
    record.state === "input-streaming" ||
    record.state === "input-available" ||
    record.state === "output-error"
  ) {
    return true
  }
  const output = record.output
  return Boolean(output && typeof output === "object" && (output as { ok?: unknown }).ok === false)
}

function visitMediaRefs(value: unknown, hashes: Set<string>, key?: string): void {
  if (typeof value === "string") {
    if (key === "text" || key === "errorText") return
    const hash = parseMediaRef(value)
    if (hash) hashes.add(hash)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) visitMediaRefs(entry, hashes)
    return
  }
  if (!value || typeof value !== "object") return
  const record = value as Record<string, unknown>
  // Never credit `cognia-media:` refs from tool input arguments or failed/pending
  // tool parts — otherwise a failed tool call naming another session's or a
  // withheld message's media ref would mint an ownership ledger row.
  if (isToolPartRecord(record)) {
    if (isFailedOrPendingToolPart(record)) return
    for (const [childKey, child] of Object.entries(record)) {
      if (childKey === "input" || childKey === "rawInput" || childKey === "errorText") continue
      visitMediaRefs(child, hashes, childKey)
    }
    return
  }
  for (const [childKey, child] of Object.entries(record)) visitMediaRefs(child, hashes, childKey)
}

export function collectMessageMediaHashes(parts: unknown): string[] {
  const hashes = new Set<string>()
  visitMediaRefs(parts, hashes)
  return [...hashes]
}

export function messageMediaRefRows(
  messageId: string,
  sessionId: string,
  parts: unknown
): MessageMediaRefRow[] {
  if (messageId.startsWith(SESSION_ASSET_OWNER_PREFIX)) {
    throw new Error("reserved_session_asset_owner")
  }
  if (messageId.startsWith(LIBRARY_OWNER_PREFIX) || sessionId === LIBRARY_REF_SESSION_ID) {
    throw new Error("reserved_library_owner")
  }
  if (messageId.startsWith(TWIN_SOURCE_OWNER_PREFIX) || sessionId === TWIN_SOURCE_REF_SESSION_ID) {
    throw new Error("reserved_twin_source_owner")
  }
  return collectMessageMediaHashes(parts).map((hash) => ({ messageId, sessionId, hash }))
}

export async function listMessageMediaRefsForSession(
  sessionId: string
): Promise<MessageMediaRefRow[]> {
  return getDb().messageMediaRefs.where("sessionId").equals(sessionId).toArray()
}

export async function isMessageMediaReferencedBySession(
  sessionId: string,
  refOrHash: string
): Promise<boolean> {
  const hash = parseMediaRef(refOrHash) ?? refOrHash
  return (
    (await getDb().messageMediaRefs.where("[sessionId+hash]").equals([sessionId, hash]).count()) > 0
  )
}

/** Keys held at once by a full sweep, and the most rows one transaction deletes. */
const MEDIA_SWEEP_PAGE = 200

/**
 * Delete stored media nothing references and no one still claims
 * (`isMediaClaimed`). With `candidates` it looks at those hashes only, without
 * it sweeps the whole store.
 */
export async function collectUnreferencedMessageMedia(
  candidates?: Iterable<string>,
  options?: { graceMs?: number; now?: number; db?: ReturnType<typeof getDb> }
): Promise<number> {
  const db = options?.db ?? getDb()
  const { graceMs = MEDIA_CLAIM_GRACE_MS, now = Date.now() } = options ?? {}
  if (!candidates) return sweepUnreferencedMessageMedia(db, now - Math.max(0, graceMs))
  const hashes = [
    ...new Set(Array.from(candidates, (candidate) => parseMediaRef(candidate) ?? candidate)),
  ]
  if (hashes.length === 0) return 0

  return db.transaction("rw", db.messageMediaRefs, db.messageMedia, async () => {
    // Keep the reference check and deletion atomic while reading only candidate blobs.
    const referencedHashes = new Set(
      await uniqueIndexKeys(db.messageMediaRefs.where("hash").anyOf(hashes))
    )
    const rows = await db.messageMedia.bulkGet(hashes.filter((hash) => !referencedHashes.has(hash)))
    const doomed = rows.flatMap((row) =>
      row && !isMediaClaimed(row, { graceMs, now }) ? [row.hash] : []
    )
    if (doomed.length > 0) await db.messageMedia.bulkDelete(doomed)
    return doomed.length
  })
}

/**
 * Walk the store oldest claim first, by index keys only: no blob is read, and
 * one page of keys is all it holds. Each page checks its references and
 * deletes inside one transaction, so a reference committed meanwhile wins.
 */
async function sweepUnreferencedMessageMedia(
  db: ReturnType<typeof getDb>,
  cutoff: number
): Promise<number> {
  let removed = 0
  let from: unknown = Dexie.minKey
  // Rows at `from` that an earlier page already kept.
  let kept = 0
  for (;;) {
    const page = await db.transaction("rw", db.messageMedia, db.messageMediaRefs, async () => {
      const expired = () =>
        db.messageMedia
          .where("lastUsedAt")
          .between(from, cutoff, true, true)
          .offset(kept)
          .limit(MEDIA_SWEEP_PAGE)
      const claims = (await expired().keys()) as number[]
      const hashes = await expired().primaryKeys()
      if (hashes.length === 0) return null
      const referenced = new Set(
        await uniqueIndexKeys(db.messageMediaRefs.where("hash").anyOf(hashes))
      )
      const doomed = hashes.filter((hash) => !referenced.has(hash))
      if (doomed.length > 0) await db.messageMedia.bulkDelete(doomed)
      const last = claims[claims.length - 1]!
      return {
        last,
        size: hashes.length,
        removed: doomed.length,
        keptAtLast: hashes.filter((hash, i) => claims[i] === last && referenced.has(hash)).length,
      }
    })
    if (!page) return removed
    removed += page.removed
    if (page.size < MEDIA_SWEEP_PAGE) return removed
    kept = page.last === from ? kept + page.keptAtLast : page.keptAtLast
    from = page.last
  }
}
