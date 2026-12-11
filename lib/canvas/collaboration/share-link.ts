/**
 * What a Canvas share link is allowed to carry.
 *
 * Three identifiers, and nothing else: which organisation, which workspace,
 * which document. Everything the joiner needs beyond that is looked up on their
 * side, under their own identity, against their own membership.
 *
 * The old link carried two things it must not:
 *
 * - **The session itself**, as JSON: the session id, the owner, the participant
 *   list, the permission flags, the document content and its whole operation
 *   log. Permissions in a link are permissions the recipient can edit, and the
 *   payload went straight into an unvalidated `JSON.parse` sink that installed
 *   whatever session it described.
 * - **A server URL**, as `?server=`, which the join page wrote into persisted
 *   settings with `enabled: true` and no validation of scheme or host at all.
 *   One click pointed a user's collaboration transport at an arbitrary machine.
 *
 * The two halves also disagreed: the panel emitted raw JSON while the page
 * `atob`ed it, so every link this app produced failed to decode.
 */

/** The identifiers a share link carries. */
export interface CanvasShareTarget {
  orgId: string
  workspaceId: string
  documentId: string
}

/** Why a link could not be read. */
export type CanvasShareLinkError = "missing" | "malformed"

export type CanvasShareLinkResult =
  { ok: true; target: CanvasShareTarget } | { ok: false; error: CanvasShareLinkError }

/**
 * Ids are opaque to this module, but they end up in URLs, in log lines and in
 * request paths, so the shape is checked rather than assumed. Anything outside
 * this alphabet is a malformed link, not a lookup that will fail later.
 */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

function isId(value: string | null | undefined): value is string {
  return typeof value === "string" && ID_PATTERN.test(value)
}

/**
 * The path a share link points at.
 *
 * Relative on purpose: the origin is wherever the app already is, so a link
 * cannot redirect the recipient's client to a different deployment.
 */
export function buildCanvasSharePath(target: CanvasShareTarget): string {
  const params = new URLSearchParams({
    org: target.orgId,
    workspace: target.workspaceId,
    document: target.documentId,
  })
  return `/canvas/join?${params.toString()}`
}

function normalizeReachableOrigin(origin: string | null | undefined): string | null {
  if (!origin || !origin.trim()) return null
  try {
    const parsed = new URL(origin.trim())
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
    if (parsed.hostname.toLowerCase() === "tauri.localhost") return null
    return parsed.origin
  } catch {
    return null
  }
}

export interface BuildCanvasShareUrlOptions {
  /** Public web origin announced by the collaboration server (`CollabConnection.webOrigin`). */
  webOrigin?: string | null
  /** Current window origin; ignored on native WebView shells (`tauri://`, `capacitor://`, `tauri.localhost`). */
  shellOrigin?: string | null
  /** True when running inside Tauri or Capacitor native WebView shells. */
  nativeShell?: boolean
}

/**
 * Full cross-device URL for a Canvas share link (A09).
 *
 * Prefers the collaboration plane's announced `webOrigin`. Falls back to the
 * browser origin only when running in a real web browser — never minting an
 * unreachable `tauri://localhost` or `capacitor://localhost` URL.
 */
export function buildCanvasShareUrl(
  target: CanvasShareTarget,
  options: BuildCanvasShareUrlOptions = {}
): string | null {
  const announced = normalizeReachableOrigin(options.webOrigin)
  if (announced) return `${announced}${buildCanvasSharePath(target)}`
  if (options.nativeShell) return null
  const shell = normalizeReachableOrigin(options.shellOrigin)
  if (!shell) return null
  return `${shell}${buildCanvasSharePath(target)}`
}

/** Read a share target out of a query string. */
export function parseCanvasShareLink(
  params: Pick<URLSearchParams, "get"> | null | undefined
): CanvasShareLinkResult {
  const orgId = params?.get("org") ?? null
  const workspaceId = params?.get("workspace") ?? null
  const documentId = params?.get("document") ?? null

  if (!orgId && !workspaceId && !documentId) {
    return { ok: false, error: "missing" }
  }
  if (!isId(orgId) || !isId(workspaceId) || !isId(documentId)) {
    return { ok: false, error: "malformed" }
  }
  return { ok: true, target: { orgId, workspaceId, documentId } }
}
