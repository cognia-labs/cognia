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
  TeamFileCommitted,
  TeamFileEmptiedTrash,
  TeamFileEntry,
  TeamFileFolderMoved,
  TeamFileIssuedToken,
  TeamFileListPage,
  TeamFilePin,
  TeamFilePrecondition,
  TeamFileRetentionMode,
  TeamFileSettings,
  TeamFileToken,
  TeamFileTokenScope,
  TeamFileTokenSelf,
  TeamFileTrashPage,
  TeamFileUploadPart,
  TeamFileUploadSource,
  TeamFileUploadView,
  TeamFileVersionWithPins,
  TeamFileView,
} from "@/types/team-files"

import { TeamFilesError, teamFilesErrorFrom } from "./errors"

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

/** A transport whose requests are retried through transient failures. */
export function retryingTransport(
  transport: TeamFilesTransport,
  options: HttpRetryOptions = {}
): TeamFilesTransport {
  return {
    baseUrl: transport.baseUrl,
    kind: transport.kind,
    request: (path, init = {}) =>
      withHttpRetry(() => transport.request(path, init), {
        ...options,
        signal: (init.signal as AbortSignal | undefined) ?? options.signal,
      }),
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
  view?: TeamFileView
  cursor?: string
  limit?: number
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

  private post<T>(path: string, body: unknown, method = "POST"): Promise<T> {
    return this.json<T>(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  }

  // ── Reading ──────────────────────────────────────────────────────────────

  list(workspaceId: string, options: ListOptions = {}): Promise<TeamFileListPage> {
    return this.json(
      `${this.base(workspaceId)}${query({
        prefix: options.prefix,
        recursive: options.recursive,
        view: options.view && options.view !== "all" ? options.view : undefined,
        cursor: options.cursor,
        limit: options.limit,
      })}`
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
  async lookup(workspaceId: string, path: string): Promise<TeamFileEntry | null> {
    try {
      return await this.json<TeamFileEntry>(`${this.base(workspaceId)}/lookup${query({ path })}`)
    } catch (error) {
      if (error instanceof TeamFilesError && error.kind === "not_found") return null
      throw error
    }
  }

  /** One entry, live or trashed. */
  entry(workspaceId: string, entryId: string): Promise<TeamFileEntry> {
    return this.json(`${this.base(workspaceId)}/entries/${seg(entryId)}`)
  }

  async versions(workspaceId: string, entryId: string): Promise<TeamFileVersionWithPins[]> {
    const body = await this.json<{ versions: TeamFileVersionWithPins[] }>(
      `${this.base(workspaceId)}/entries/${seg(entryId)}/versions`
    )
    return body.versions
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
  reserve(workspaceId: string, input: ReserveInput): Promise<TeamFileUploadView> {
    return this.post(`${this.base(workspaceId)}/uploads`, {
      path: input.path,
      byteLength: input.byteLength,
      sha256: input.sha256,
      mediaType: input.mediaType,
      idempotencyKey: input.idempotencyKey,
      ...preconditionFields(input.precondition),
      ...(input.source ? { source: input.source } : {}),
    })
  }

  upload(workspaceId: string, uploadId: string): Promise<TeamFileUploadView> {
    return this.json(`${this.base(workspaceId)}/uploads/${seg(uploadId)}`)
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
    override: CompleteOverride = {}
  ): Promise<TeamFileCommitted> {
    return this.post(`${this.base(workspaceId)}/uploads/${seg(uploadId)}/complete`, {
      ...(override.path ? { path: override.path } : {}),
      ...(override.precondition ? preconditionFields(override.precondition) : {}),
    })
  }

  async abortUpload(workspaceId: string, uploadId: string): Promise<void> {
    await this.send(`${this.base(workspaceId)}/uploads/${seg(uploadId)}`, { method: "DELETE" })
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

  moveFolder(workspaceId: string, from: string, to: string): Promise<TeamFileFolderMoved> {
    return this.post(`${this.base(workspaceId)}/folders/move`, { from, to })
  }

  trash(workspaceId: string, entryId: string, base: RevisionBase): Promise<TeamFileEntry> {
    return this.post(`${this.base(workspaceId)}/entries/${seg(entryId)}/trash`, base)
  }

  async trashFolder(workspaceId: string, path: string): Promise<number> {
    const body = await this.post<{ trashed: number }>(`${this.base(workspaceId)}/folders/trash`, {
      path,
    })
    return body.trashed
  }

  /** Restore to the entry's own path, or to `path`; an occupied target is a conflict. */
  restore(workspaceId: string, entryId: string, path?: string): Promise<TeamFileEntry> {
    return this.post(
      `${this.base(workspaceId)}/entries/${seg(entryId)}/restore`,
      path ? { path } : {}
    )
  }

  /** Delete an entry and all its versions now (Maintainers; refused while pinned). */
  async purge(workspaceId: string, entryId: string): Promise<void> {
    await this.send(`${this.base(workspaceId)}/entries/${seg(entryId)}`, { method: "DELETE" })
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
    options: { cursor?: string; limit?: number } = {}
  ): Promise<TeamFileTrashPage> {
    return this.json(`${this.base(workspaceId)}/trash${query(options)}`)
  }

  emptyTrash(workspaceId: string): Promise<TeamFileEmptiedTrash> {
    return this.json(`${this.base(workspaceId)}/trash`, { method: "DELETE" })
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
    options: { ttlMs?: number } = {}
  ): Promise<TeamFilePin> {
    return this.post(`${this.base(workspaceId)}/versions/${seg(versionId)}/pins`, {
      holderKind: "run",
      holderId,
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    })
  }

  async unpin(workspaceId: string, versionId: string, holderId: string): Promise<void> {
    await this.send(
      `${this.base(workspaceId)}/versions/${seg(versionId)}/pins/run/${seg(holderId)}`,
      { method: "DELETE" }
    )
  }
}
