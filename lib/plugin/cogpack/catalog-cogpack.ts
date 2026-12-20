// Fetch a cogpack a GitHub marketplace catalog lists, and refuse it unless it
// is exactly what the catalog pinned (ADR-0271 §10).
//
// A catalog entry carries two pins. `sha256` names the file's bytes, so a
// mirror, a force-pushed branch or a swapped release asset cannot hand over
// something else under the same name. `publisherKey` names the key the
// cogpack's own Ed25519 signature must verify against, so a pack that verifies
// against SOME key is not enough: it has to be the publisher the catalog
// vouches for. The signature itself is checked by `inspectCogpack`, the same
// reader the cogpack import uses; this module only adds the two comparisons
// the import cannot make on its own, because a file picked from disk comes
// with no pins.
//
// The verified bytes then go through the ordinary import review
// (`CogpackImportDialog`), which applies the plugin policy, shows the members
// and installs nothing without consent.

import { decodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import type { CatalogCogpack } from "@/lib/plugin/package/github-marketplace"
import { sha256Bytes } from "@/lib/utils/hash"

import { COGPACK_LIMITS, inspectCogpack, type InspectedCogpack } from "./package"

const GITHUB_API = "https://api.github.com"
const DOWNLOAD_TIMEOUT_MS = 60_000

/** Why a downloaded cogpack is not what its catalog pinned. */
export type CatalogCogpackRefusal = "sha256-mismatch" | "unsigned" | "publisher-mismatch"

/** The bytes arrived but do not match a pin; nothing was imported. */
export class CatalogCogpackRefusedError extends Error {
  readonly reason: CatalogCogpackRefusal
  /** The pinned value (sha256 hex or base64 key). */
  readonly expected: string
  /** What the file actually had, when it had anything. */
  readonly actual?: string

  constructor(reason: CatalogCogpackRefusal, expected: string, actual?: string) {
    super(
      reason === "sha256-mismatch"
        ? `cogpack bytes do not match the catalog's sha256 (expected ${expected}, got ${actual})`
        : reason === "unsigned"
          ? "cogpack is not signed, but the catalog pins a publisher key"
          : `cogpack is signed by a different key than the catalog pins (expected ${expected}, got ${actual})`
    )
    this.name = "CatalogCogpackRefusedError"
    this.reason = reason
    this.expected = expected
    if (actual !== undefined) this.actual = actual
  }
}

/** The file could not be fetched at all. */
export class CatalogCogpackDownloadError extends Error {
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = "CatalogCogpackDownloadError"
    if (status !== undefined) this.status = status
  }
}

export interface CatalogCogpackDeps {
  fetch: (url: string, init: Parameters<typeof proxyFetch>[1]) => Promise<Response>
  inspect: (bytes: Uint8Array) => Promise<InspectedCogpack>
  sha256: (bytes: Uint8Array) => Promise<string>
}

const defaultDeps: CatalogCogpackDeps = {
  fetch: (url, init) => proxyFetch(url, init),
  inspect: inspectCogpack,
  sha256: sha256Bytes,
}

/** The URL a cogpack's bytes are read from, and the media type to ask for. */
export function catalogCogpackRequest(cogpack: Pick<CatalogCogpack, "location">): {
  url: string
  accept: string
} {
  const { location } = cogpack
  if (location.kind === "https") return { url: location.url, accept: "application/octet-stream" }
  const { owner, repo, ref } = location.github
  const path = location.path.split("/").map(encodeURIComponent).join("/")
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : ""
  // The contents API with the raw media type returns the file itself rather
  // than base64 JSON, which is capped at 1 MB.
  return {
    url: `${GITHUB_API}/repos/${owner}/${repo}/contents/${path}${query}`,
    accept: "application/vnd.github.raw",
  }
}

/** The file name the import review shows for a catalog cogpack. */
export function catalogCogpackFileName(cogpack: Pick<CatalogCogpack, "location" | "name">): string {
  const path =
    cogpack.location.kind === "https"
      ? new URL(cogpack.location.url).pathname
      : cogpack.location.path
  const last = path.split("/").filter(Boolean).pop()
  return last ? decodeURIComponent(last) : `${cogpack.name}.cogpack`
}

/** Download a catalog cogpack's bytes, bounded by the cogpack archive limit. */
export async function downloadCatalogCogpack(
  cogpack: Pick<CatalogCogpack, "location">,
  deps: CatalogCogpackDeps = defaultDeps
): Promise<Uint8Array> {
  const { url, accept } = catalogCogpackRequest(cogpack)
  const response = await deps.fetch(url, {
    headers: { Accept: accept },
    timeout: DOWNLOAD_TIMEOUT_MS,
    blockPrivateHosts: true,
    maxResponseBytes: COGPACK_LIMITS.maxCompressedBytes,
  })
  if (!response.ok) {
    throw new CatalogCogpackDownloadError(
      `download failed with HTTP ${response.status}`,
      response.status
    )
  }
  return new Uint8Array(await response.arrayBuffer())
}

function sameKey(a: string, b: string): boolean {
  let left: Uint8Array
  let right: Uint8Array
  try {
    left = decodeBase64(a)
    right = decodeBase64(b)
  } catch {
    return false
  }
  return left.byteLength === right.byteLength && left.every((byte, i) => byte === right[i])
}

/**
 * Check downloaded bytes against the catalog's pins. Throws
 * `CatalogCogpackRefusedError` on a mismatch, or whatever `inspectCogpack`
 * throws for a malformed archive or a signature that does not verify.
 */
export async function verifyCatalogCogpack(
  bytes: Uint8Array,
  cogpack: Pick<CatalogCogpack, "sha256" | "publisherKey">,
  deps: CatalogCogpackDeps = defaultDeps
): Promise<InspectedCogpack> {
  // Bytes first: nothing about a file that is not the pinned one is worth
  // parsing.
  const actual = (await deps.sha256(bytes)).toLowerCase()
  if (actual !== cogpack.sha256.toLowerCase()) {
    throw new CatalogCogpackRefusedError("sha256-mismatch", cogpack.sha256, actual)
  }
  const inspected = await deps.inspect(bytes)
  const signature = inspected.manifest.signature
  if (!signature) throw new CatalogCogpackRefusedError("unsigned", cogpack.publisherKey)
  if (!sameKey(signature.publicKey, cogpack.publisherKey)) {
    throw new CatalogCogpackRefusedError(
      "publisher-mismatch",
      cogpack.publisherKey,
      signature.publicKey
    )
  }
  return inspected
}

/** Download and verify, returning bytes ready for the cogpack import review. */
export async function fetchVerifiedCatalogCogpack(
  cogpack: CatalogCogpack,
  deps: CatalogCogpackDeps = defaultDeps
): Promise<{ name: string; bytes: Uint8Array; inspected: InspectedCogpack }> {
  const bytes = await downloadCatalogCogpack(cogpack, deps)
  const inspected = await verifyCatalogCogpack(bytes, cogpack, deps)
  return { name: catalogCogpackFileName(cogpack), bytes, inspected }
}
