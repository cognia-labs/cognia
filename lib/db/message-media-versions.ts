/**
 * Canonical versions of message media (ADR-0262 S2, audit F03).
 *
 * A media key is the SHA-256 of the original bytes, but the canonical blob
 * stored under it is each device's own downscale: two devices can hold
 * different canonical bytes under one key, and a damaged row can hold bytes
 * that match nothing. A thread handoff names each attachment by the source's
 * key plus the digest of the source's canonical bytes. When this device keeps
 * different canonical bytes under that key, the verified copy goes under a
 * separate version key instead: `putMessageMedia` never replaces a stored
 * canonical, and the sessions that already use it keep their bytes.
 *
 * The version key is derived from the digest with a domain prefix, so it never
 * collides with an original-bytes key, and it stays a 64-hex hash that the
 * paired-device media route accepts.
 *
 * Every place that matches handoff media against what is stored (preflight,
 * receive, the HostState import and the standalone import) goes through these
 * functions, so they agree on which local row stands for an attachment.
 */

import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"

import { sha256Bytes, sha256String } from "@/lib/utils/hash"

import {
  deleteMessageMedia,
  getMessageMedia,
  mediaRef,
  parseMediaRef,
  putMessageMedia,
} from "./message-media"

/** What a canonical copy must be to stand for an attachment. */
export interface CanonicalExpectation {
  mediaType: string
  byteLength: number
  /** SHA-256 hex of the canonical bytes. */
  digest: string
}

/** An attachment as a handoff manifest names it: the source's media ref plus what its canonical is. */
export interface CanonicalAttachment extends CanonicalExpectation {
  attachmentId: string
}

const VERSION_KEY_DOMAIN = "cognia-media-version:"

/** The media hash a canonical version is stored under when the source key holds other bytes. */
export function canonicalVersionHash(digest: string): Promise<string> {
  return sha256String(`${VERSION_KEY_DOMAIN}${digest}`)
}

async function isExpected(
  bytes: Uint8Array,
  mediaType: string,
  expected: CanonicalExpectation
): Promise<boolean> {
  return (
    mediaType === expected.mediaType &&
    bytes.byteLength === expected.byteLength &&
    (await sha256Bytes(bytes)) === expected.digest
  )
}

/** The canonical bytes stored under `hash` when they are exactly `expected`; null otherwise. */
export async function readMatchingCanonical(
  hash: string,
  expected: CanonicalExpectation
): Promise<Uint8Array | null> {
  const row = await getMessageMedia(hash)
  if (!row || row.canonicalAvailable === false) return null
  if (row.mediaType !== expected.mediaType || row.blob.size !== expected.byteLength) return null
  const bytes = new Uint8Array(await readBlobAsArrayBuffer(row.blob))
  return (await isExpected(bytes, row.mediaType, expected)) ? bytes : null
}

/**
 * The local hash that holds exactly `expected`: the source key when its
 * canonical matches, else the version key when its canonical matches, else
 * null. Both are tried: a row that exists but does not match never hides the
 * other.
 */
export async function findCanonicalVersion(
  sourceHash: string | null,
  expected: CanonicalExpectation
): Promise<string | null> {
  if (sourceHash && (await readMatchingCanonical(sourceHash, expected))) return sourceHash
  const versionHash = await canonicalVersionHash(expected.digest)
  return (await readMatchingCanonical(versionHash, expected)) ? versionHash : null
}

/**
 * Store `bytes` where the attachment's references can reach them and return
 * that local hash, or null when the bytes are not `expected` (the caller then
 * tries its next candidate).
 *
 * The source key takes them when it is free or holds only a thumbnail. A
 * different canonical already there is left alone, and the bytes go under the
 * version key. Only this function writes a version key, so a version row that
 * does not match is damaged and is replaced. Each write is read back, because
 * another writer may fill the key first with its own canonical.
 */
export async function placeCanonicalVersion(
  sourceHash: string | null,
  bytes: Uint8Array,
  mediaType: string,
  expected: CanonicalExpectation,
  now: number = Date.now()
): Promise<string | null> {
  if (!(await isExpected(bytes, mediaType, expected))) return null
  const existing = await findCanonicalVersion(sourceHash, expected)
  if (existing) return existing
  const row = (hash: string) => ({
    hash,
    blob: new Blob([bytes as BlobPart], { type: mediaType }),
    mediaType,
    byteSize: bytes.byteLength,
    width: 0,
    height: 0,
    canonicalAvailable: true,
    createdAt: now,
    lastUsedAt: now,
  })
  if (sourceHash) {
    const current = await getMessageMedia(sourceHash)
    if (!current || current.canonicalAvailable === false) {
      await putMessageMedia(row(sourceHash))
      if (await readMatchingCanonical(sourceHash, expected)) return sourceHash
    }
  }
  const versionHash = await canonicalVersionHash(expected.digest)
  if (await getMessageMedia(versionHash)) await deleteMessageMedia(versionHash)
  await putMessageMedia(row(versionHash))
  return (await readMatchingCanonical(versionHash, expected)) ? versionHash : null
}

/**
 * The local `cognia-media:` ref for each attachment, keyed by its
 * `attachmentId`, or null when any attachment has no matching local copy.
 * Imports use it to point the imported messages at the bytes the handoff
 * verified, which may sit under the version key rather than the source's.
 */
export async function resolveCanonicalRefs(
  attachments: readonly CanonicalAttachment[]
): Promise<Map<string, string> | null> {
  const refs = new Map<string, string>()
  for (const attachment of attachments) {
    if (refs.has(attachment.attachmentId)) continue
    const local = await findCanonicalVersion(parseMediaRef(attachment.attachmentId), attachment)
    if (!local) return null
    refs.set(attachment.attachmentId, mediaRef(local))
  }
  return refs
}

/** `parts` with every file part whose URL `refs` names pointed at its local ref instead. */
export function withLocalFileRefs<Part>(
  parts: readonly Part[],
  refs: ReadonlyMap<string, string>
): Part[] {
  return parts.map((part) => {
    const file = part as { type?: unknown; url?: unknown }
    if (file.type !== "file" || typeof file.url !== "string") return part
    const local = refs.get(file.url)
    return local && local !== file.url ? ({ ...part, url: local } as Part) : part
  })
}
