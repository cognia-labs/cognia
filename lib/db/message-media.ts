/**
 * Content-addressed store for images carried by chat messages (Dexie v128).
 *
 * Chat images used to ride as base64 `data:` URLs inlined into
 * `messages.parts`. That put the same bytes in four places at once — the Dexie
 * row, the Zustand store, the DOM attribute and the decoded bitmap — and
 * virtualization can only reclaim the last two. A session of agent screenshots
 * measured 717MB of base64 against 2.2GB of renderer heap.
 *
 * Here the bytes live as Blobs, which IndexedDB keeps out-of-line, and a
 * message carries only `{ ref, mediaType, width, height, byteSize }`. Loading a
 * session no longer deserializes a single image.
 *
 * Keyed by content hash, so one screenshot referenced from twenty turns is
 * stored once — agent transcripts repeat frames constantly.
 */

import { getDb, type CogniaDB } from "./schema"
import type { MessageMediaRow } from "@cognia/plugin-contract/lib/db/message-media"
export type { MessageMediaRow } from "@cognia/plugin-contract/lib/db/message-media"

/** Prefix that marks a media reference inside a message part. */
export const MEDIA_REF_PREFIX = "cognia-media:"

/**
 * How long bytes stay claimed after they were last stored. An image is written
 * slightly before the message that references it, so collecting inside this
 * window would delete a live image.
 */
export const MEDIA_CLAIM_GRACE_MS = 60_000

/**
 * Whether unreferenced bytes may still be about to gain their reference.
 * Measured from `lastUsedAt`, not `createdAt`: re-adding bytes the store
 * already holds claims them again.
 */
export function isMediaClaimed(
  row: Pick<MessageMediaRow, "createdAt" | "lastUsedAt" | "reclaimed">,
  { graceMs = MEDIA_CLAIM_GRACE_MS, now = Date.now() }: { graceMs?: number; now?: number } = {}
): boolean {
  const windowMs = row.reclaimed ? Math.max(graceMs, MEDIA_CLAIM_GRACE_MS) : graceMs
  return now - Math.max(row.createdAt, row.lastUsedAt) < windowMs
}

/** `cognia-media:<hash>` for a hash, the canonical reference form. */
export function mediaRef(hash: string): string {
  return `${MEDIA_REF_PREFIX}${hash}`
}

/** The hash inside a `cognia-media:` reference, or null for anything else. */
export function parseMediaRef(value: string | undefined | null): string | null {
  if (!value || !value.startsWith(MEDIA_REF_PREFIX)) return null
  const hash = value.slice(MEDIA_REF_PREFIX.length)
  return hash.length > 0 ? hash : null
}

export function isMediaRef(value: string | undefined | null): boolean {
  return parseMediaRef(value) !== null
}

/**
 * Insert `row` unless its hash is already stored.
 *
 * Deliberately not a `put`: re-storing an identical hash would rewrite
 * megabytes of Blob for no reason, and would clobber an `originalBlob` that an
 * earlier upload contributed and a later agent screenshot of the same frame
 * knows nothing about. Returns the reference either way.
 *
 * Every call claims the bytes from now (`isMediaClaimed`), whatever timestamp
 * the caller carries: an imported row keeps the age it had on its old device.
 */
export async function putMessageMedia(
  row: MessageMediaRow,
  db: CogniaDB = getDb()
): Promise<string> {
  await db.transaction("rw", db.messageMedia, async () => {
    const existing = await db.messageMedia.get(row.hash)
    const lastUsedAt = Math.max(row.lastUsedAt, Date.now())
    if (existing) {
      const claim = { lastUsedAt, reclaimed: true }
      if (existing.canonicalAvailable === false && row.canonicalAvailable !== false) {
        await db.messageMedia.update(row.hash, {
          mediaType: row.mediaType,
          width: row.width,
          height: row.height,
          blob: row.blob,
          byteSize: row.byteSize,
          canonicalAvailable: true,
          ...claim,
        })
      } else if (row.canonicalAvailable === false && existing.thumbBlob === undefined) {
        const thumbBlob = row.thumbBlob ?? row.blob
        await db.messageMedia.update(row.hash, {
          thumbBlob,
          thumbByteSize: thumbBlob.size,
          thumbWidth: row.thumbWidth ?? row.width,
          thumbHeight: row.thumbHeight ?? row.height,
          ...claim,
        })
      } else {
        await db.messageMedia.update(row.hash, claim)
      }
      return
    }
    await db.messageMedia.add({ ...row, thumbByteSize: row.thumbBlob?.size ?? 0, lastUsedAt })
  })
  return mediaRef(row.hash)
}

/**
 * Row for a hash or `cognia-media:` reference. A read is not a claim: bytes
 * viewed a moment ago must still go when their conversation is deleted.
 */
export async function getMessageMedia(refOrHash: string): Promise<MessageMediaRow | undefined> {
  return getDb().messageMedia.get(parseMediaRef(refOrHash) ?? refOrHash)
}

/** Read stored bytes and claim them for a reference that is about to be written. */
export async function claimMessageMedia(hash: string): Promise<MessageMediaRow | undefined> {
  const db = getDb()
  return db.transaction("rw", db.messageMedia, async () => {
    const row = await db.messageMedia.get(hash)
    if (row) await db.messageMedia.update(hash, { lastUsedAt: Date.now(), reclaimed: true })
    return row
  })
}

/** Rows for several references in one pass. Missing hashes are skipped. */
export async function getManyMessageMedia(refsOrHashes: string[]): Promise<MessageMediaRow[]> {
  const hashes = refsOrHashes.map((value) => parseMediaRef(value) ?? value)
  if (hashes.length === 0) return []
  const rows = await getDb().messageMedia.bulkGet(hashes)
  return rows.filter((row): row is MessageMediaRow => row !== undefined)
}

/** True when the hash is already stored — lets ingest skip re-encoding. */
export async function hasMessageMedia(refOrHash: string): Promise<boolean> {
  const hash = parseMediaRef(refOrHash) ?? refOrHash
  return (await getDb().messageMedia.where("hash").equals(hash).count()) > 0
}

export async function deleteMessageMedia(refOrHash: string): Promise<void> {
  const hash = parseMediaRef(refOrHash) ?? refOrHash
  await getDb().messageMedia.delete(hash)
}
