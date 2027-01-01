// Pure loading/decryption orchestration for the public share viewer, kept out
// of the React component so it can be unit-tested. Reuses the already-tested
// share crypto — the key never leaves the browser; it comes from the URL
// `#fragment`. Errors are returned as stable reason codes (not English
// strings) so the viewer can translate them via next-intl.
//
// URL shape (unified across all kinds, schema v54 / ADR-0037):
//   ${base}/share/view?c=<code>#k=<key>
// The `code` is a public lookup id (query param); the `key` is the secret
// decryption key and stays in the `#fragment`, which browsers never transmit.

import { bytesToHex } from "@noble/hashes/utils.js"
import { isTransientHttpStatus, withHttpRetry } from "@/lib/network/http-retry"
import { decodeShareKey } from "./keys"
import {
  openShareEnvelope,
  randomBytes,
  envelopeRequiresPassphrase,
  SharePassphraseRequiredError,
  ShareIntegrityError,
} from "./crypto"
import type { SharePayload, ShareEnvelopeV1, ReadShareResponse, SharePublicMetadata } from "./types"

/** Stable, translatable failure reasons for a `{ status: "error" }` state. */
export type ShareLoadErrorReason = "not-a-link" | "network" | "invalid-key" | "integrity"

export interface ShareReadRequest {
  baseUrl: string
  code: string
  key: string
  claimClockOffsetMs?: number
  signal?: AbortSignal
}

/**
 * Where an envelope was read and the read ticket that came with it. Carried
 * through a passphrase retry so the files stay reachable without spending
 * another view.
 */
export interface ShareEnvelopeReadContext {
  baseUrl: string
  code: string
  readTicket?: string
  readTicketExpiresAt?: number
}

/**
 * What the viewer needs to download a share's files (ADR-0222): the key
 * material the envelope was opened with — derived once, passphrase included —
 * and the ticket the envelope read issued. `readTicket` is absent when the
 * server predates file blobs or has no ticket key; the files are then listed
 * but cannot be fetched.
 */
export interface ShareFilesAccess extends ShareEnvelopeReadContext {
  material: Uint8Array
}

export type ShareLoadState =
  | { status: "loading" }
  | { status: "unavailable" }
  | {
      status: "passphrase-pending"
      request: ShareReadRequest
      burnAfterRead: boolean
      maxViews?: number
    }
  | { status: "confirm"; request: ShareReadRequest }
  | {
      status: "passphrase"
      envelope: ShareEnvelopeV1
      key: string
      wrong?: boolean
      read?: ShareEnvelopeReadContext
    }
  | { status: "error"; reason: ShareLoadErrorReason; retry?: ShareReadRequest; retryUntil?: number }
  | { status: "ready"; payload: SharePayload; files?: ShareFilesAccess }

/** Extract `{ code, key }` from `?c=<code>` + `#k=<key>`. Null if malformed. */
export function parseShareLocation(
  search: string,
  hash: string
): { code: string; key: string } | null {
  const code = new URLSearchParams(search.replace(/^\?/, "")).get("c")
  const key = new URLSearchParams(hash.replace(/^#/, "")).get("k")
  if (!code || !key) return null
  return { code, key }
}

const CLAIM_WINDOW_MS = 60_000

class ClaimRejected extends Error {}

interface Claim {
  id: string
  until: number
}

const claims = new WeakMap<ShareReadRequest, Claim>()

function claimFor(request: ShareReadRequest): Claim | undefined {
  if (request.claimClockOffsetMs === undefined) return
  const previous = claims.get(request)
  if (previous) return previous
  const now = Date.now()
  const timestamp = (now + request.claimClockOffsetMs).toString(16).padStart(16, "0")
  const claim = { id: timestamp + bytesToHex(randomBytes(24)), until: now + CLAIM_WINDOW_MS }
  claims.set(request, claim)
  return claim
}

async function fetchEnvelopeRead(
  request: ShareReadRequest,
  fetchImpl: typeof fetch,
  claim?: Claim
): Promise<ReadShareResponse | null> {
  const url = request.baseUrl + "/v1/share/" + encodeURIComponent(request.code)
  if (request.signal?.aborted) return null
  if (!claim) {
    const response = await fetchImpl(url, { cache: "no-store", signal: request.signal })
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json()
  }
  const remaining = claim.until - Date.now()
  if (remaining <= 0) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), remaining)
  const signal = request.signal
    ? AbortSignal.any([controller.signal, request.signal])
    : controller.signal
  try {
    let body: ReadShareResponse | undefined
    const response = await withHttpRetry(
      async () => {
        const result = await fetchImpl(url + "/claim", {
          method: "POST",
          redirect: "error",
          headers: { "Idempotency-Key": claim.id },
          cache: "no-store",
          signal,
        })
        if (result.ok) body = await result.json()
        return result
      },
      { signal }
    )
    if (response.status === 404 || response.status === 409) return null
    if (!response.ok && !isTransientHttpStatus(response.status)) throw new ClaimRejected()
    if (!body) throw new Error(`HTTP ${response.status}`)
    return body
  } finally {
    clearTimeout(timer)
  }
}

/** Decrypt an envelope into a payload, mapping crypto errors to a load state. */
export async function decryptEnvelope(
  envelope: ShareEnvelopeV1,
  keyB64: string,
  passphrase?: string,
  read?: ShareEnvelopeReadContext
): Promise<ShareLoadState> {
  const keep = read ? { read } : {}
  try {
    const { payload, material } = await openShareEnvelope(
      envelope,
      decodeShareKey(keyB64),
      passphrase
    )
    if (read && payload.files && payload.files.length > 0) {
      return { status: "ready", payload, files: { ...read, material } }
    }
    return { status: "ready", payload }
  } catch (err) {
    if (err instanceof SharePassphraseRequiredError) {
      return { status: "passphrase", envelope, key: keyB64, ...keep }
    }
    if (err instanceof ShareIntegrityError) {
      return { status: "error", reason: "integrity" }
    }
    // Wrong key, or wrong passphrase on a protected share.
    if (envelopeRequiresPassphrase(envelope) && passphrase !== undefined) {
      return { status: "passphrase", envelope, key: keyB64, wrong: true, ...keep }
    }
    return { status: "error", reason: "invalid-key" }
  }
}

/** Non-consuming lifecycle lookup. Never falls back to the consuming GET. */
async function fetchShareMetadata(
  baseUrl: string,
  code: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<SharePublicMetadata | null> {
  const res = await fetchImpl(`${baseUrl}/v1/share/${encodeURIComponent(code)}/metadata`, {
    cache: "no-store",
    signal,
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body: unknown = await res.json()
  if (!body || typeof body !== "object") throw new Error("Invalid share metadata")
  const metadata = body as SharePublicMetadata
  if (
    typeof metadata.passphrase !== "boolean" ||
    typeof metadata.burnAfterRead !== "boolean" ||
    (metadata.maxViews !== undefined &&
      (!Number.isInteger(metadata.maxViews) || metadata.maxViews < 1))
  ) {
    throw new Error("Invalid share metadata")
  }
  const result: SharePublicMetadata = {
    passphrase: metadata.passphrase,
    burnAfterRead: metadata.burnAfterRead,
    maxViews: metadata.maxViews,
    expiresAt: metadata.expiresAt,
  }
  if (res.headers.get("X-Share-Claim") === "1") {
    const serverTime = Number(res.headers.get("X-Share-Time"))
    if (!Number.isSafeInteger(serverTime) || serverTime <= 0) throw new Error("Invalid share time")
    result.claimClockOffsetMs = serverTime - Date.now()
  }
  return result
}

/** Consume a view only after the recipient has supplied any required passphrase. */
export async function openShare(
  request: ShareReadRequest,
  passphrase?: string,
  fetchImpl: typeof fetch = fetch
): Promise<ShareLoadState> {
  let read: ReadShareResponse | null
  let claim: Claim | undefined
  try {
    claim = claimFor(request)
    read = await fetchEnvelopeRead(request, fetchImpl, claim)
  } catch (error) {
    if (claim && !(error instanceof ClaimRejected) && Date.now() < claim.until) {
      return { status: "error", reason: "network", retry: request, retryUntil: claim.until }
    }
    return { status: "error", reason: "network" }
  }
  if (!read) return { status: "unavailable" }
  if (!read.envelope) return { status: "error", reason: "network" }
  const context: ShareEnvelopeReadContext = {
    baseUrl: request.baseUrl,
    code: request.code,
    ...(typeof read.readTicket === "string" ? { readTicket: read.readTicket } : {}),
    ...(typeof read.readTicketExpiresAt === "number"
      ? { readTicketExpiresAt: read.readTicketExpiresAt }
      : {}),
  }
  // A wrong passphrase retains the envelope (and its read ticket) in the
  // returned state. Retrying decrypts it locally instead of spending another
  // view on the server.
  return decryptEnvelope(read.envelope, request.key, passphrase, context)
}

/** Parse → inspect lifecycle → gate protected/limited views → fetch and decrypt. */
export async function loadShare(
  baseUrl: string,
  search: string,
  hash: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<ShareLoadState> {
  const loc = parseShareLocation(search, hash)
  if (!loc) return { status: "error", reason: "not-a-link" }
  try {
    decodeShareKey(loc.key)
  } catch {
    return { status: "error", reason: "invalid-key" }
  }
  let metadata: SharePublicMetadata | null
  try {
    metadata = await fetchShareMetadata(baseUrl, loc.code, fetchImpl, signal)
  } catch {
    return { status: "error", reason: "network" }
  }
  if (!metadata || signal?.aborted) return { status: "unavailable" }
  const request = { baseUrl, ...loc, claimClockOffsetMs: metadata.claimClockOffsetMs, signal }
  if (metadata.passphrase) {
    return {
      status: "passphrase-pending",
      request,
      burnAfterRead: metadata.burnAfterRead,
      maxViews: metadata.maxViews,
    }
  }
  if (metadata.burnAfterRead || metadata.maxViews !== undefined) {
    return { status: "confirm", request }
  }
  return openShare(request, undefined, fetchImpl)
}
