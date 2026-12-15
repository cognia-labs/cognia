/**
 * Host-internal file handoff, inbound original reference, and deliverable
 * contracts shared by connector turns, execution run staging, deliverable
 * registration, and cross-agent delegation.
 *
 * Kept outside `packages/plugin-contract` so host-side file staging and
 * deliverable flows do not mutate the frozen plugin authoring-kit contract.
 */

export type FileHandoffPermission = "read" | "deliver"

export interface FileHandoffProvenance {
  sourceRunId?: string
  originConversationKey?: string
  adapterId?: string
  messageId?: string
  senderId?: string
}

/**
 * Immutable, content-addressed file reference passed across turn boundaries:
 * inbound attachment → run input, workspace output → deliverable, or
 * parent agent ↔ child subagent handoff.
 */
export interface FileHandoffItem {
  assetId: string
  sessionId: string
  filename: string
  mediaType: string
  byteSize: number
  /** Lowercase hex SHA-256 of the immutable bytes stored in SessionAsset. */
  sha256: string
  permission: FileHandoffPermission
  caption?: string
  provenance?: FileHandoffProvenance
}

/**
 * Durable reference to an inbound connector original stored in the encrypted
 * Rust attachment cache. Persisted inside `event.channelData.inboundOriginals`
 * so crash-recovered inbound jobs retain access to original bytes without
 * altering the frozen `MessageSegment` wire type.
 */
export interface InboundOriginalRef {
  /** Key matching the inbound segment (`seg.url` or `seg:<index>`). */
  segmentKey: string
  adapterId: string
  remoteRef: string
  cacheKey: string
  name: string
  mimeType: string
  sizeBytes: number
  sha256?: string
  assetId?: string
}

/**
 * Compact, immutable reference placed in `OutboundRequest` file segments so
 * `outboundQueue` rows never embed multi-megabyte `data:` URLs or volatile
 * workspace paths. Resolved from `SessionAsset` with SHA-256 verification right
 * before adapter dispatch.
 */
export const COGNIA_SESSION_ASSET_SCHEME = "cognia-session-asset://"

const HEX_SHA256_RE = /^[0-9a-f]{64}$/i

export interface ParsedSessionAssetUri {
  sessionId: string
  assetId: string
  expectedSha256?: string
}

export function isSessionAssetUri(uri: string | undefined): uri is string {
  return typeof uri === "string" && uri.startsWith(COGNIA_SESSION_ASSET_SCHEME)
}

export function buildSessionAssetUri(
  sessionId: string,
  assetId: string,
  expectedSha256?: string
): string {
  if (!sessionId.trim() || !assetId.trim()) {
    throw new Error("buildSessionAssetUri requires non-empty sessionId and assetId")
  }
  const base = `${COGNIA_SESSION_ASSET_SCHEME}${encodeURIComponent(sessionId)}/${encodeURIComponent(assetId)}`
  if (expectedSha256) {
    if (!HEX_SHA256_RE.test(expectedSha256)) {
      throw new Error("buildSessionAssetUri expectedSha256 must be a 64-char hex digest")
    }
    return `${base}?sha256=${expectedSha256.toLowerCase()}`
  }
  return base
}

export function parseSessionAssetUri(uri: string): ParsedSessionAssetUri | null {
  if (!isSessionAssetUri(uri)) return null
  const rest = uri.slice(COGNIA_SESSION_ASSET_SCHEME.length)
  const queryIdx = rest.indexOf("?")
  const pathPart = queryIdx >= 0 ? rest.slice(0, queryIdx) : rest
  const queryPart = queryIdx >= 0 ? rest.slice(queryIdx + 1) : ""
  const slashIdx = pathPart.indexOf("/")
  if (slashIdx <= 0 || slashIdx === pathPart.length - 1) return null
  const rawSession = pathPart.slice(0, slashIdx)
  const rawAsset = pathPart.slice(slashIdx + 1)
  if (rawAsset.includes("/")) return null
  let sessionId: string
  let assetId: string
  try {
    sessionId = decodeURIComponent(rawSession)
    assetId = decodeURIComponent(rawAsset)
  } catch {
    return null
  }
  if (!sessionId.trim() || !assetId.trim()) return null
  let expectedSha256: string | undefined
  if (queryPart) {
    const params = new URLSearchParams(queryPart)
    const digest = params.get("sha256")
    if (digest !== null) {
      if (!HEX_SHA256_RE.test(digest)) return null
      expectedSha256 = digest.toLowerCase()
    }
  }
  return {
    sessionId,
    assetId,
    ...(expectedSha256 ? { expectedSha256 } : {}),
  }
}

export function isValidHexSha256(value: unknown): value is string {
  return typeof value === "string" && HEX_SHA256_RE.test(value)
}

export function isFileHandoffItem(value: unknown): value is FileHandoffItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.assetId === "string" &&
    candidate.assetId.trim().length > 0 &&
    typeof candidate.sessionId === "string" &&
    candidate.sessionId.trim().length > 0 &&
    typeof candidate.filename === "string" &&
    candidate.filename.trim().length > 0 &&
    typeof candidate.mediaType === "string" &&
    candidate.mediaType.trim().length > 0 &&
    typeof candidate.byteSize === "number" &&
    Number.isSafeInteger(candidate.byteSize) &&
    candidate.byteSize >= 0 &&
    isValidHexSha256(candidate.sha256) &&
    (candidate.permission === "read" || candidate.permission === "deliver") &&
    (candidate.caption === undefined || typeof candidate.caption === "string")
  )
}
