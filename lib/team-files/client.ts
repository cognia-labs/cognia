/**
 * The team-files client (ADR-0262): one method per route of the collaboration
 * server's `/v1/orgs/{org}/workspaces/{ws}/team-files` API, over an injected
 * transport so the browser, the desktop and the CLI share it.
 *
 * Two transports:
 *
 * - {@link grantTransport}: a person. `CollabClient` exchanges their Logto
 *   access token for the server's short-lived grant, caches it per org and
 *   retries once on a 401.
 * - {@link tokenTransport}: a team-files access token (`cgtf_…`), for CI and
 *   Runners. It is bound to one workspace; {@link TeamFilesClient.tokenSelf}
 *   says which.
 *
 * Every write names its base (a version, a revision, "must not exist", or
 * force), and a refusal is a {@link TeamFilesError} whose `kind` says what
 * to do about it. Moving bytes is `./upload` and `./download`; this file only
 * speaks the routes.
 */

import { CollabError, type CollabClient } from "@/lib/collab/client"
import { withHttpRetry, type HttpRetryOptions } from "@/lib/network/http-retry"

import type {
  TeamFileAccessRequest,
  TeamFileAccessRequestPage,
  TeamFileAccessRequestStatus,
  TeamFileCommitted,
  TeamFileEmptiedTrash,
  TeamFileEntry,
  TeamFileFolder,
  TeamFileFolderMoved,
  TeamFileFolderPurged,
  TeamFileFolderRestored,
  TeamFileFolderTrashed,
  TeamFileGrant,
  TeamFileGrantPermission,
  TeamFileIssuedToken,
  TeamFileListPage,
  TeamFilePersonAccess,
  TeamFilePin,
  TeamFilePrecondition,
  TeamFileRecipient,
  TeamFileResourceAccess,
  TeamFileResourceKind,
  TeamFileRetentionMode,
  TeamFileReviewedAccessRequest,
  TeamFileSearchPage,
  TeamFileSettings,
  TeamFileSharedPage,
  TeamFileToken,
  TeamFileTokenScope,
  TeamFileTokenSelf,
  TeamFileTrashPage,
  TeamFileTrashSummary,
  TeamFileUploadPart,
  TeamFileUploadSource,
  TeamFileUploadView,
  TeamFileVersionsPage,
  TeamFileVersionWithPins,
  TeamFileView,
} from "@/types/team-files"

import { isTeamFilesError, TeamFilesError, teamFilesErrorFrom } from "./errors"

/** The collaboration protocol these routes are spoken in (`x-cognia-collab-protocol`). */
export const TEAM_FILES_PROTOCOL_VERSION = "2"

/** Every access token's secret starts with this. */
export const TEAM_FILES_TOKEN_PREFIX = "cgtf_"

/**
 * A collaboration server URL as requests are built on it: http(s) only (a
 * bare host means https), no query or fragment, no trailing slash, any path
 * prefix kept.
 */
export function normalizeTeamFilesServerUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error("a collaboration server URL is required")
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("the collaboration server URL must be http or https")
  }
  url.hash = ""
  url.search = ""
  return url.toString().replace(/\/+$/, "")
}

/** How requests reach the server, authenticated. */
export interface TeamFilesTransport {
  /** The server's normalized origin, for messages. */
  readonly baseUrl: string
  /** Whether this transport is an access token (some routes are person-only). */
  readonly kind: "person" | "token"
  /** One authenticated request; `path` starts with `/v1/orgs/`. */
  request(path: string, init?: RequestInit): Promise<Response>
}

/**
 * A person, through `CollabClient`'s grant exchange for `orgId`.
 *
 * A refused exchange (signed out, not a member, a server fault) comes back
 * as the answer it was, so the client reads it like any other refusal and a
 * retry loop treats only a transient one as worth repeating. A network
 * failure still throws.
 */
export function grantTransport(
  client: Pick<CollabClient, "authorizedRequest">,
  orgId: string,
  baseUrl: string
): TeamFilesTransport {
  return {
    baseUrl: normalizeTeamFilesServerUrl(baseUrl),
    kind: "person",
    request: async (path, init) => {
      try {
        return await client.authorizedRequest(orgId, path, init)
      } catch (error) {
        if (!(error instanceof CollabError)) throw error
        return new Response(
          JSON.stringify({
            error: error.message,
            ...(error.reason ? { reason: error.reason } : {}),
          }),
          { status: error.status, headers: { "content-type": "application/json" } }
        )
      }
    },
  }
}

/** Combine two optional AbortSignals without leaking listeners when both exist. */
function combineSignals(
  a?: AbortSignal | null,
  b?: AbortSignal | null
): { signal?: AbortSignal; dispose: () => void } {
  if (!a && !b) return { dispose: () => {} }
  if (!a) return { signal: b ?? undefined, dispose: () => {} }
  if (!b || a === b) return { signal: a, dispose: () => {} }
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any([a, b]), dispose: () => {} }
  }
  const controller = new AbortController()
  const onAbort = (source: AbortSignal) => () => controller.abort(source.reason)
  if (a.aborted) {
    controller.abort(a.reason)
    return { signal: controller.signal, dispose: () => {} }
  }
  if (b.aborted) {
    controller.abort(b.reason)
    return { signal: controller.signal, dispose: () => {} }
  }
  const onA = onAbort(a)
  const onB = onAbort(b)
  a.addEventListener("abort", onA, { once: true })
  b.addEventListener("abort", onB, { once: true })
  return {
    signal: controller.signal,
    dispose: () => {
      a.removeEventListener("abort", onA)
      b.removeEventListener("abort", onB)
    },
  }
}

/** A transport whose requests are retried through transient failures. */
export function retryingTransport(
  transport: TeamFilesTransport,
  options: HttpRetryOptions = {}
): TeamFilesTransport {
  return {
    baseUrl: transport.baseUrl,
    kind: transport.kind,
    request: async (path, init = {}) => {
      const merged = combineSignals(options.signal, init.signal)
      const nextInit = merged.signal ? { ...init, signal: merged.signal } : init
      try {
        return await withHttpRetry(() => transport.request(path, nextInit), {
          ...options,
          signal: merged.signal,
        })
      } finally {
        merged.dispose()
      }
    },
  }
}

export type TeamFilesFetch = (input: string, init?: RequestInit) => Promise<Response>

/** A team-files access token, sent as is. */
export function tokenTransport(input: {
  baseUrl: string
  token: string
  fetchImpl: TeamFilesFetch
}): TeamFilesTransport {
  const token = input.token.trim()
  if (!token.startsWith(TEAM_FILES_TOKEN_PREFIX)) {
    throw new Error(`a team-files access token starts with ${TEAM_FILES_TOKEN_PREFIX}`)
  }
  const baseUrl = normalizeTeamFilesServerUrl(input.baseUrl)
  return {
    baseUrl,
    kind: "token",
    request: (path, init = {}) =>
      input.fetchImpl(`${baseUrl}${path}`, {
        ...init,
        headers: {
          ...(init.body && typeof init.body === "string"
            ? { "content-type": "application/json" }
            : {}),
          ...(init.headers as Record<string, string> | undefined),
          "x-cognia-collab-protocol": TEAM_FILES_PROTOCOL_VERSION,
          authorization: `Bearer ${token}`,
        },
      }),
  }
}

export interface ListOptions {
  /** A folder path; absent or empty lists the root. */
  prefix?: string
  /** Every file below the prefix instead of one level of files and folders. */
  recursive?: boolean
  /** Return only folder items, skipping file rows. */
  foldersOnly?: boolean
  /** The `snapshot` of the listing held: `unchanged: true` while it is current. */
  since?: string
  view?: TeamFileView
  cursor?: string
  limit?: number
  signal?: AbortSignal
}

export interface ReserveInput {
  path: string
  byteLength: number
  sha256: string
  mediaType: string
  /** Stable across retries of one upload: the server answers a retry with the same upload. */
  idempotencyKey: string
  precondition: TeamFilePrecondition
  source?: TeamFileUploadSource
}

/** A completion that resolves a conflict without sending the bytes again. */
export interface CompleteOverride {
  path?: string
  precondition?: TeamFilePrecondition
}

/** What a metadata write is based on: the revision read, or force. */
export type RevisionBase = { baseRevision: number } | { force: true }

export interface PutSettingsInput {
  quotaBytes: number | null
  retentionMode: TeamFileRetentionMode
  retentionValue?: number
  baseRevision: number
}

export interface IssueTokenInput {
  name: string
  scope: TeamFileTokenScope
  /** Epoch milliseconds; at most a year away. Absent: the server's default (90 days). */
  expiresAt?: number
  /** Stable per issuance attempt so retries never mint duplicate tokens. */
  idempotencyKey?: string
}

export interface DownloadOptions {
  /** A specific version; absent serves the current one. */
  versionId?: string
  /** Resume from this byte (inclusive) to the end. */
  fromByte?: number
  signal?: AbortSignal
}

function preconditionFields(precondition: TeamFilePrecondition): Record<string, unknown> {
  switch (precondition.kind) {
    case "mustNotExist":
      return { mustNotExist: true }
    case "baseVersion":
      return { baseVersionId: precondition.versionId }
    case "force":
      return { force: true }
  }
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === false || value === "") continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ""
}

function seg(value: string): string {
  return encodeURIComponent(value)
}

export class TeamFilesClient {
  readonly transport: TeamFilesTransport
  readonly orgId: string

  constructor(input: { transport: TeamFilesTransport; orgId: string }) {
    this.transport = input.transport
    this.orgId = input.orgId
  }

  private base(workspaceId: string): string {
    return `/v1/orgs/${seg(this.orgId)}/workspaces/${seg(workspaceId)}/team-files`
  }

  /** A request whose non-ok answer becomes a {@link TeamFilesError}. */
  private async send(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await this.transport.request(path, init)
    if (!response.ok) throw await teamFilesErrorFrom(response)
    return response
  }

  private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.send(path, init)
    return (await response.json()) as T
  }

  private post<T>(path: string, body: unknown, method = "POST", signal?: AbortSignal): Promise<T> {
    return this.json<T>(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    })
  }

  // ── Reading ──────────────────────────────────────────────────────────────

  list(workspaceId: string, options: ListOptions = {}): Promise<TeamFileListPage> {
    return this.json(
      `${this.base(workspaceId)}${query({
        prefix: options.prefix,
        recursive: options.recursive,
        foldersOnly: options.foldersOnly,
        since: options.since,
        view: options.view && options.view !== "all" ? options.view : undefined,
        cursor: options.cursor,
        limit: options.limit,
      })}`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  /** Every page of a listing, in order. */
  async *listAll(
    workspaceId: string,
    options: Omit<ListOptions, "cursor"> = {}
  ): AsyncGenerator<TeamFileListPage["items"][number]> {
    let cursor: string | undefined
    do {
      const page = await this.list(workspaceId, { ...options, ...(cursor ? { cursor } : {}) })
      yield* page.items
      cursor = page.nextCursor
    } while (cursor)
  }

  /** The live entry at a path (any case), or `null` when nothing lives there. */
  async lookup(
    workspaceId: string,
    path: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileEntry | null> {
    try {
      return await this.json<TeamFileEntry>(
        `${this.base(workspaceId)}/lookup${query({ path })}`,
        options.signal ? { signal: options.signal } : {}
      )
    } catch (error) {
      if (error instanceof TeamFilesError && error.kind === "not_found") return null
      throw error
    }
  }

  /** One entry, live or trashed. */
  entry(
    workspaceId: string,
    entryId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileEntry> {
    return this.json(
      `${this.base(workspaceId)}/entries/${seg(entryId)}`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  async versions(
    workspaceId: string,
    entryId: string,
    options: { cursor?: string; limit?: number; signal?: AbortSignal } = {}
  ): Promise<TeamFileVersionWithPins[]> {
    const page = await this.versionsPage(workspaceId, entryId, options)
    return page.versions
  }

  versionsPage(
    workspaceId: string,
    entryId: string,
    options: { cursor?: string; limit?: number; signal?: AbortSignal } = {}
  ): Promise<TeamFileVersionsPage> {
    return this.json<TeamFileVersionsPage>(
      `${this.base(workspaceId)}/entries/${seg(entryId)}/versions${query({
        cursor: options.cursor,
        limit: options.limit,
      })}`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  /**
   * An entry's bytes, unread: `200` with the whole file, or `206` from
   * `fromByte` on. The headers name the version, length and SHA-256.
   */
  download(workspaceId: string, entryId: string, options: DownloadOptions = {}): Promise<Response> {
    const headers: Record<string, string> = {}
    if (options.fromByte !== undefined && options.fromByte > 0) {
      headers.range = `bytes=${options.fromByte}-`
    }
    return this.send(
      `${this.base(workspaceId)}/entries/${seg(entryId)}/content${query({ version: options.versionId })}`,
      { method: "GET", headers, ...(options.signal ? { signal: options.signal } : {}) }
    )
  }

  // ── Uploading ────────────────────────────────────────────────────────────

  /** Reserve an upload, or get back the one this idempotency key already reserved. */
  reserve(
    workspaceId: string,
    input: ReserveInput,
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileUploadView> {
    return this.post(
      `${this.base(workspaceId)}/uploads`,
      {
        path: input.path,
        byteLength: input.byteLength,
        sha256: input.sha256,
        mediaType: input.mediaType,
        idempotencyKey: input.idempotencyKey,
        ...preconditionFields(input.precondition),
        ...(input.source ? { source: input.source } : {}),
      },
      "POST",
      options.signal
    )
  }

  upload(
    workspaceId: string,
    uploadId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileUploadView> {
    return this.json(
      `${this.base(workspaceId)}/uploads/${seg(uploadId)}`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  putPart(
    workspaceId: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
    sha256: string,
    signal?: AbortSignal
  ): Promise<TeamFileUploadPart> {
    return this.json(`${this.base(workspaceId)}/uploads/${seg(uploadId)}/parts/${partNumber}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "x-cognia-sha256": sha256 },
      body: bytes as unknown as BodyInit,
      ...(signal ? { signal } : {}),
    })
  }

  /** Commit a fully sent upload. Committing again returns the version the first commit wrote. */
  complete(
    workspaceId: string,
    uploadId: string,
    override: CompleteOverride = {},
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileCommitted> {
    return this.post(
      `${this.base(workspaceId)}/uploads/${seg(uploadId)}/complete`,
      {
        ...(override.path ? { path: override.path } : {}),
        ...(override.precondition ? preconditionFields(override.precondition) : {}),
      },
      "POST",
      options.signal
    )
  }

  async abortUpload(
    workspaceId: string,
    uploadId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<void> {
    await this.send(`${this.base(workspaceId)}/uploads/${seg(uploadId)}`, {
      method: "DELETE",
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }

  // ── Changing entries ─────────────────────────────────────────────────────

  move(
    workspaceId: string,
    entryId: string,
    path: string,
    base: RevisionBase
  ): Promise<TeamFileEntry> {
    return this.post(`${this.base(workspaceId)}/entries/${seg(entryId)}/move`, { path, ...base })
  }

  moveFolder(
    workspaceId: string,
    from: string,
    to: string,
    options: { baseSeq?: number } = {}
  ): Promise<TeamFileFolderMoved> {
    return this.post(`${this.base(workspaceId)}/folders/move`, {
      from,
      to,
      ...(options.baseSeq !== undefined ? { baseSeq: options.baseSeq } : {}),
    })
  }

  trash(workspaceId: string, entryId: string, base: RevisionBase): Promise<TeamFileEntry> {
    return this.post(`${this.base(workspaceId)}/entries/${seg(entryId)}/trash`, base)
  }

  /** Trash the folder at `path`; one with no files in it answers `trashed: 0`. */
  trashFolder(
    workspaceId: string,
    path: string,
    options: { baseSeq?: number } = {}
  ): Promise<TeamFileFolderTrashed> {
    return this.post<TeamFileFolderTrashed>(`${this.base(workspaceId)}/folders/trash`, {
      path,
      ...(options.baseSeq !== undefined ? { baseSeq: options.baseSeq } : {}),
    })
  }

  /**
   * Restore to the entry's own path, or to `path`; an occupied target is a
   * conflict, and so is an entry that changed since `baseRevision`.
   */
  restore(
    workspaceId: string,
    entryId: string,
    options: { path?: string; baseRevision: number }
  ): Promise<TeamFileEntry> {
    return this.post(`${this.base(workspaceId)}/entries/${seg(entryId)}/restore`, {
      ...(options.path ? { path: options.path } : {}),
      baseRevision: options.baseRevision,
    })
  }

  /** Delete a trashed entry and all its versions now (Maintainers; refused while live or pinned). */
  async purge(
    workspaceId: string,
    entryId: string,
    options: { baseRevision?: number } = {}
  ): Promise<void> {
    await this.send(
      `${this.base(workspaceId)}/entries/${seg(entryId)}${query({
        baseRevision: options.baseRevision,
      })}`,
      { method: "DELETE" }
    )
  }

  /** Make an older version current again, as a new version. */
  promote(
    workspaceId: string,
    entryId: string,
    versionId: string,
    base: { baseVersionId: string } | { force: true }
  ): Promise<TeamFileCommitted> {
    return this.post(
      `${this.base(workspaceId)}/entries/${seg(entryId)}/versions/${seg(versionId)}/promote`,
      base
    )
  }

  // ── Trash ────────────────────────────────────────────────────────────────

  trashList(
    workspaceId: string,
    options: { cursor?: string; limit?: number; signal?: AbortSignal } = {}
  ): Promise<TeamFileTrashPage> {
    return this.json(
      `${this.base(workspaceId)}/trash${query({
        cursor: options.cursor,
        limit: options.limit,
      })}`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  /** What emptying the Trash now would take and keep (Maintainers, as emptying it is). */
  trashSummary(
    workspaceId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileTrashSummary> {
    return this.json(
      `${this.base(workspaceId)}/trash/summary`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  /** Delete for good what was in the Trash at `trashedBefore`, a summary's `asOf`. */
  emptyTrash(workspaceId: string, trashedBefore: number): Promise<TeamFileEmptiedTrash> {
    return this.json(`${this.base(workspaceId)}/trash${query({ trashedBefore })}`, {
      method: "DELETE",
    })
  }

  // ── Settings ─────────────────────────────────────────────────────────────

  settings(workspaceId: string): Promise<TeamFileSettings> {
    return this.json(`${this.base(workspaceId)}/settings`)
  }

  putSettings(workspaceId: string, input: PutSettingsInput): Promise<TeamFileSettings> {
    return this.post(`${this.base(workspaceId)}/settings`, input, "PUT")
  }

  // ── Access tokens ────────────────────────────────────────────────────────

  async tokens(workspaceId: string): Promise<TeamFileToken[]> {
    const body = await this.json<{ tokens: TeamFileToken[] }>(`${this.base(workspaceId)}/tokens`)
    return body.tokens
  }

  issueToken(workspaceId: string, input: IssueTokenInput): Promise<TeamFileIssuedToken> {
    return this.post(`${this.base(workspaceId)}/tokens`, input)
  }

  revokeToken(workspaceId: string, tokenId: string): Promise<TeamFileToken> {
    return this.json(`${this.base(workspaceId)}/tokens/${seg(tokenId)}`, { method: "DELETE" })
  }

  /** What the transport's access token is for. Refused for a person. */
  tokenSelf(): Promise<TeamFileTokenSelf> {
    return this.json(`/v1/orgs/${seg(this.orgId)}/team-files/token`)
  }

  // ── Pins ─────────────────────────────────────────────────────────────────

  /**
   * Pin a version for a run, or renew the caller's own pin: the lease ends
   * `ttlMs` from now (the server's default, a day, when absent) and a renewal
   * never moves it earlier. Reading the workspace is enough.
   */
  pin(
    workspaceId: string,
    versionId: string,
    holderId: string,
    options: { ttlMs?: number; signal?: AbortSignal } = {}
  ): Promise<TeamFilePin> {
    return this.post(
      `${this.base(workspaceId)}/versions/${seg(versionId)}/pins`,
      {
        holderKind: "run",
        holderId,
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      },
      "POST",
      options.signal
    )
  }

  async unpin(
    workspaceId: string,
    versionId: string,
    holderId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<void> {
    await this.send(
      `${this.base(workspaceId)}/versions/${seg(versionId)}/pins/run/${seg(holderId)}`,
      { method: "DELETE", ...(options.signal ? { signal: options.signal } : {}) }
    )
  }

  // ── Persistent Folders ─────────────────────────────────────────────

  createFolder(
    workspaceId: string,
    input: { path: string; restricted?: boolean },
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileFolder> {
    return this.post(
      `${this.base(workspaceId)}/folders`,
      {
        path: input.path,
        ...(input.restricted !== undefined ? { restricted: input.restricted } : {}),
      },
      "POST",
      options.signal
    )
  }

  folder(
    workspaceId: string,
    folderId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileFolder> {
    return this.json(
      `${this.base(workspaceId)}/folders/${seg(folderId)}`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  updateFolder(
    workspaceId: string,
    folderId: string,
    input: { path?: string; restricted?: boolean; baseRevision?: number },
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileFolder> {
    return this.json(`${this.base(workspaceId)}/folders/${seg(folderId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }

  trashFolderById(
    workspaceId: string,
    folderId: string,
    options: { baseRevision?: number; baseSeq?: number; signal?: AbortSignal } = {}
  ): Promise<TeamFileFolderTrashed> {
    return this.post(
      `${this.base(workspaceId)}/folders/${seg(folderId)}/trash`,
      {
        ...(options.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
        ...(options.baseSeq !== undefined ? { baseSeq: options.baseSeq } : {}),
      },
      "POST",
      options.signal
    )
  }

  restoreFolder(
    workspaceId: string,
    folderId: string,
    options: { path?: string; baseRevision?: number; signal?: AbortSignal } = {}
  ): Promise<TeamFileFolderRestored> {
    return this.post(
      `${this.base(workspaceId)}/folders/${seg(folderId)}/restore`,
      {
        ...(options.path ? { path: options.path } : {}),
        ...(options.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
      },
      "POST",
      options.signal
    )
  }

  purgeFolder(
    workspaceId: string,
    folderId: string,
    options: { baseRevision?: number; signal?: AbortSignal } = {}
  ): Promise<TeamFileFolderPurged> {
    return this.json(
      `${this.base(workspaceId)}/folders/${seg(folderId)}${query({
        baseRevision: options.baseRevision,
      })}`,
      { method: "DELETE", ...(options.signal ? { signal: options.signal } : {}) }
    )
  }

  // ── Grants & Direct Recipient Sharing ─────────────────────────────

  /**
   * What the caller may do with one file or folder, or `null` when the server
   * does not say: one that predates the question answers 404. Unknown is not
   * "no"; the write itself is then where they find out.
   */
  async resourceAccess(
    workspaceId: string,
    input: { resourceKind: TeamFileResourceKind; resourceId: string },
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileResourceAccess | null> {
    try {
      return await this.json<TeamFileResourceAccess>(
        `${this.base(workspaceId)}/access${query({
          resourceKind: input.resourceKind,
          resourceId: input.resourceId,
        })}`,
        options.signal ? { signal: options.signal } : {}
      )
    } catch (error) {
      if (isTeamFilesError(error) && error.kind === "not_found") return null
      throw error
    }
  }

  /**
   * What somebody else may do with a file or folder now, and what gives it to
   * them. For those who may share or manage it.
   */
  personAccess(
    workspaceId: string,
    userId: string,
    input: { resourceKind: TeamFileResourceKind; resourceId: string },
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFilePersonAccess> {
    return this.json(
      `${this.base(workspaceId)}/access/people/${seg(userId)}${query({
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
      })}`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  listGrants(
    workspaceId: string,
    options: {
      resourceKind?: TeamFileResourceKind
      resourceId?: string
      signal?: AbortSignal
    } = {}
  ): Promise<TeamFileGrant[]> {
    return this.json(
      `${this.base(workspaceId)}/grants${query({
        resourceKind: options.resourceKind,
        resourceId: options.resourceId,
      })}`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  upsertGrant(
    workspaceId: string,
    input: {
      resourceKind: TeamFileResourceKind
      resourceId: string
      granteeUserId: string
      permission: TeamFileGrantPermission
      expiresAt?: number
    },
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileGrant> {
    return this.post(`${this.base(workspaceId)}/grants`, input, "POST", options.signal)
  }

  revokeGrant(
    workspaceId: string,
    grantId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileGrant> {
    return this.json(`${this.base(workspaceId)}/grants/${seg(grantId)}`, {
      method: "DELETE",
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }

  // ── Access Requests ───────────────────────────────────────────────

  listAccessRequests(
    workspaceId: string,
    options: { status?: TeamFileAccessRequestStatus; signal?: AbortSignal } = {}
  ): Promise<TeamFileAccessRequest[]> {
    return this.json(
      `${this.base(workspaceId)}/access-requests${query({ status: options.status })}`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  /**
   * Requests across every workspace: this person's own (newest first), or those
   * waiting for them (longest first). `null` from a server that only answers
   * one workspace at a time.
   */
  async listOrgAccessRequests(options: {
    mine?: boolean
    status?: TeamFileAccessRequestStatus
    cursor?: string
    signal?: AbortSignal
  }): Promise<TeamFileAccessRequestPage | null> {
    try {
      return await this.json<TeamFileAccessRequestPage>(
        `/v1/orgs/${seg(this.orgId)}/team-files/access-requests${query({
          mine: options.mine,
          status: options.status,
          cursor: options.cursor,
        })}`,
        options.signal ? { signal: options.signal } : {}
      )
    } catch (error) {
      if (isTeamFilesError(error) && error.kind === "not_found") return null
      throw error
    }
  }

  createAccessRequest(
    workspaceId: string,
    input: {
      resourceKind: TeamFileResourceKind
      resourceId: string
      requestedPermission?: TeamFileGrantPermission
      reason?: string
    },
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileAccessRequest> {
    return this.post(
      `${this.base(workspaceId)}/access-requests`,
      {
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        ...(input.requestedPermission ? { requestedPermission: input.requestedPermission } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      },
      "POST",
      options.signal
    )
  }

  reviewAccessRequest(
    workspaceId: string,
    requestId: string,
    input: {
      decision: "approve" | "deny"
      permission?: TeamFileGrantPermission
      expiresAt?: number
      note?: string
    },
    options: { signal?: AbortSignal } = {}
  ): Promise<TeamFileReviewedAccessRequest> {
    return this.post(
      `${this.base(workspaceId)}/access-requests/${seg(requestId)}/review`,
      input,
      "POST",
      options.signal
    )
  }

  // ── Cross-Folder & Org Search + Shared-with-me ────────────

  searchWorkspace(
    workspaceId: string,
    input: { q: string; folderId?: string; cursor?: string; limit?: number; signal?: AbortSignal }
  ): Promise<TeamFileSearchPage> {
    return this.json(
      `${this.base(workspaceId)}/search${query({
        q: input.q,
        folderId: input.folderId,
        cursor: input.cursor,
        limit: input.limit,
      })}`,
      input.signal ? { signal: input.signal } : {}
    )
  }

  searchOrg(input: {
    q: string
    cursor?: string
    limit?: number
    signal?: AbortSignal
  }): Promise<TeamFileSearchPage> {
    return this.json(
      `/v1/orgs/${seg(this.orgId)}/team-files/search${query({
        q: input.q,
        cursor: input.cursor,
        limit: input.limit,
      })}`,
      input.signal ? { signal: input.signal } : {}
    )
  }

  sharedWithMe(
    options: { cursor?: string; limit?: number; signal?: AbortSignal } = {}
  ): Promise<TeamFileSharedPage> {
    return this.json(
      `/v1/orgs/${seg(this.orgId)}/team-files/shared-with-me${query({
        cursor: options.cursor,
        limit: options.limit,
      })}`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  listRecipients(
    options: { q?: string; limit?: number; signal?: AbortSignal } = {}
  ): Promise<TeamFileRecipient[]> {
    return this.json(
      `/v1/orgs/${seg(this.orgId)}/team-files/recipients${query({
        q: options.q,
        limit: options.limit,
      })}`,
      options.signal ? { signal: options.signal } : {}
    )
  }
}
