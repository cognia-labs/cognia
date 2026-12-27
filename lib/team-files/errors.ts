/**
 * A team-files request the server refused, in the terms a caller acts on
 * (ADR-0262). The CLI maps each kind to its own exit code; the Files
 * location to its own message.
 */

import type {
  TeamFileAccessRequest,
  TeamFileEntry,
  TeamFileFolder,
  TeamFileResourceKind,
  TeamFileToken,
} from "@/types/team-files"

export type TeamFilesErrorKind =
  /** No usable credential: signed out, a grant the server no longer takes, a dead token. */
  | "unauthorized"
  /** The caller may not do this (role, token scope, or a person-only action). */
  | "forbidden"
  /** The workspace is out of quota; reads and deletes still work. */
  | "quota"
  /** The org's file-sharing policy has team files off. */
  | "disabled"
  /** The `team-files` rollout does not admit this (paused, killed, an old client). */
  | "feature_unavailable"
  /** Gone, or never visible to this caller. */
  | "not_found"
  /** The base the write named is stale, or the path is taken; see `reason` and `current`. */
  | "conflict"
  /** Larger than the workspace accepts; see `maxBytes`. */
  | "too_large"
  /** Malformed: a bad path, a missing base, a digest that does not match. */
  | "invalid"
  /** Too many uploads open at once. */
  | "rate_limited"
  /** A byte range outside the file. */
  | "range"
  /** The server or its storage is unavailable; worth trying again. */
  | "unavailable"

export interface TeamFilesErrorDetail {
  status: number
  kind: TeamFilesErrorKind
  /** The server's reason (`version_mismatch`, `token_scope`, …), when it gave one. */
  reason?: string
  /** For a conflict: what lives at the path now, when the server said. */
  current?: TeamFileEntry
  /** For a folder conflict: the server's current folder row, when given. */
  folder?: TeamFileFolder
  /** For `access_request_exists`: the already-pending request. */
  request?: TeamFileAccessRequest
  /** For `token_already_issued`: the token already minted for this idempotency key. */
  token?: TeamFileToken
  /** For `too_large`: the largest file accepted. */
  maxBytes?: number
  /** For `feature_unavailable`: the rollout's state and reason. */
  feature?: { state?: string; reason?: string }
  /** For `restricted_folder` / `access_denied`: resource details so the UI can offer Request access. */
  resourceKind?: TeamFileResourceKind
  resourceId?: string
  /** Where the restricted folder is: it may be above what was opened. */
  resourcePath?: string
  canRequestAccess?: boolean
}

export class TeamFilesError extends Error {
  readonly status: number
  readonly kind: TeamFilesErrorKind
  readonly reason?: string
  readonly current?: TeamFileEntry
  readonly folder?: TeamFileFolder
  readonly request?: TeamFileAccessRequest
  readonly token?: TeamFileToken
  readonly maxBytes?: number
  readonly feature?: { state?: string; reason?: string }
  readonly resourceKind?: TeamFileResourceKind
  readonly resourceId?: string
  readonly resourcePath?: string
  readonly canRequestAccess?: boolean

  constructor(message: string, detail: TeamFilesErrorDetail) {
    super(message)
    this.name = "TeamFilesError"
    this.status = detail.status
    this.kind = detail.kind
    if (detail.reason !== undefined) this.reason = detail.reason
    if (detail.current !== undefined) this.current = detail.current
    if (detail.folder !== undefined) this.folder = detail.folder
    if (detail.request !== undefined) this.request = detail.request
    if (detail.token !== undefined) this.token = detail.token
    if (detail.maxBytes !== undefined) this.maxBytes = detail.maxBytes
    if (detail.feature !== undefined) this.feature = detail.feature
    if (detail.resourceKind !== undefined) this.resourceKind = detail.resourceKind
    if (detail.resourceId !== undefined) this.resourceId = detail.resourceId
    if (detail.resourcePath !== undefined) this.resourcePath = detail.resourcePath
    if (detail.canRequestAccess !== undefined) this.canRequestAccess = detail.canRequestAccess
  }
}

export function isTeamFilesError(error: unknown): error is TeamFilesError {
  return error instanceof TeamFilesError
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined
}

function kindOf(status: number, body: Record<string, unknown>): TeamFilesErrorKind {
  const reason = text(body.reason)
  switch (status) {
    case 401:
      return "unauthorized"
    case 403:
      if (body.error === "feature_unavailable") return "feature_unavailable"
      if (reason === "quota_exceeded") return "quota"
      if (reason === "team_files_disabled") return "disabled"
      return "forbidden"
    case 404:
      return "not_found"
    case 409:
      return "conflict"
    case 413:
      return "too_large"
    case 416:
      return "range"
    case 422:
      return "invalid"
    case 429:
      return "rate_limited"
    default:
      return "unavailable"
  }
}

/** Read a non-ok answer into a {@link TeamFilesError}. Never throws itself. */
export async function teamFilesErrorFrom(response: Response): Promise<TeamFilesError> {
  let body: Record<string, unknown> = {}
  try {
    const parsed = (await response.json()) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>
    }
  } catch {
    // A proxy's HTML page or an empty body: the status still says enough.
  }
  const kind = kindOf(response.status, body)
  const reason = text(body.reason)
  const detail: TeamFilesErrorDetail = { status: response.status, kind }
  if (reason) detail.reason = reason
  const current = body.current
  if (kind === "conflict" && current && typeof current === "object" && "id" in current) {
    detail.current = current as TeamFileEntry
  }
  const folder = body.folder
  if (kind === "conflict" && folder && typeof folder === "object" && "id" in folder) {
    detail.folder = folder as TeamFileFolder
  }
  const request = body.request
  if (kind === "conflict" && request && typeof request === "object" && "id" in request) {
    detail.request = request as TeamFileAccessRequest
  }
  const token = body.token
  if (kind === "conflict" && token && typeof token === "object" && "id" in token) {
    detail.token = token as TeamFileToken
  }
  if (typeof body.maxBytes === "number") detail.maxBytes = body.maxBytes
  if (body.resourceKind === "folder" || body.resourceKind === "entry") {
    detail.resourceKind = body.resourceKind
  }
  const resourceId = text(body.resourceId)
  if (resourceId) detail.resourceId = resourceId
  const resourcePath = text(body.resourcePath)
  if (resourcePath) detail.resourcePath = resourcePath
  if (typeof body.canRequestAccess === "boolean") detail.canRequestAccess = body.canRequestAccess
  if (kind === "feature_unavailable") {
    detail.feature = {}
    const state = text(body.state)
    if (state) detail.feature.state = state
    if (reason) detail.feature.reason = reason
  }
  const error = text(body.error)
  const message =
    error && error !== "forbidden" && error !== "conflict"
      ? error
      : reason
        ? `${kind}: ${reason}`
        : `team files returned ${response.status}`
  return new TeamFilesError(message, detail)
}
