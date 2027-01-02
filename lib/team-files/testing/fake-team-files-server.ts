/**
 * An in-memory team-files server for client tests (not shipped). It answers
 * the routes `TeamFilesClient` speaks for one org with the rules of
 * `crates/cognia-collab-server/src/team_files_api.rs`: every write states its
 * base, a reused idempotency key answers with its old upload whatever its
 * state, parts carry their digest, completion checks the whole file's digest,
 * a commit is idempotent, paths are unique case-insensitively, and a byte
 * range resumes a download.
 *
 * It is honest. Tests play a failing network with {@link FakeTeamFilesServer.failNext}
 * and an odd server by editing its state.
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"

import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

import type {
  TeamFileAccess,
  TeamFileAccessRequest,
  TeamFileAccessSource,
  TeamFileEntry,
  TeamFileFolder,
  TeamFileGrant,
  TeamFileGrantPermission,
  TeamFileListItem,
  TeamFilePin,
  TeamFileRecipient,
  TeamFileResourceAccess,
  TeamFileResourceKind,
  TeamFileRetentionMode,
  TeamFileSearchHit,
  TeamFileSettings,
  TeamFileSharedItem,
  TeamFileToken,
  TeamFileTokenScope,
  TeamFileUpload,
  TeamFileUploadPart,
  TeamFileVersion,
} from "@/types/team-files"

import type { TeamFilesTransport } from "../client"
import { normalizeTeamFolder, normalizeTeamPath, teamPathKey, teamPathName } from "../location"

interface UploadRecord {
  upload: TeamFileUpload
  parts: Map<number, { part: TeamFileUploadPart; bytes: Uint8Array }>
  path: string
  precondition: Record<string, unknown>
  /** Where the upload came from, kept with the version it commits. */
  source?: { method?: "person" | "agent"; hostId?: string; sessionId?: string; runId?: string }
  committedVersionId?: string
}

interface EntryRecord {
  entry: Omit<TeamFileEntry, "currentVersion"> & { currentVersionId: string }
  changeSeq: number
  /** The folder deletion that put it in the Trash; none when it went there on its own. */
  trashBatchId?: string
}

interface TokenRecord {
  token: TeamFileToken
  secret: string
  idempotencyKey?: string
}

export interface FakeTeamFilesServerOptions {
  orgId: string
  workspaces: {
    id: string
    name: string
    role?: "viewer" | "member" | "maintainer"
    featureState?: "available" | "existing-only" | "read-only" | "off"
    /** Other people's roles here; somebody not named has none. */
    members?: Record<string, "viewer" | "member" | "maintainer">
  }[]
  /** The person every grant speaks for. */
  userId?: string
  partSize?: number
  now?: () => number
}

function digest(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes))
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function conflict(reason: string, current?: TeamFileEntry): Response {
  return json({ error: "conflict", reason, ...(current ? { current } : {}) }, 409)
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

async function bodyBytes(init: RequestInit): Promise<Uint8Array> {
  const body = init.body
  if (body === undefined || body === null) return new Uint8Array()
  if (body instanceof Uint8Array) return new Uint8Array(body)
  if (typeof body === "string") return new TextEncoder().encode(body)
  return new Uint8Array(await new Response(body as BodyInit).arrayBuffer())
}

export class FakeTeamFilesServer {
  readonly orgId: string
  readonly workspaces: FakeTeamFilesServerOptions["workspaces"]
  readonly userId: string
  partSize: number
  readonly uploads = new Map<string, UploadRecord>()
  readonly entries = new Map<string, EntryRecord>()
  readonly folders = new Map<string, TeamFileFolder>()
  readonly grants = new Map<string, TeamFileGrant>()
  readonly accessRequests = new Map<string, TeamFileAccessRequest>()
  readonly workspaceSettings = new Map<string, TeamFileSettings>()
  readonly auditEvents: Array<{
    id: string
    orgId: string
    workspaceId: string | null
    actorUserId: string
    targetUserId: string | null
    invitationId: string | null
    action: string
    oldRole: string | null
    newRole: string | null
    reason: string
    requestId: string
    grantId: string | null
    source: Record<string, unknown>
    createdAt: number
  }> = []
  readonly recipients: TeamFileRecipient[] = []
  readonly versions = new Map<string, TeamFileVersion>()
  readonly blobs = new Map<string, Uint8Array>()
  readonly tokens = new Map<string, TokenRecord>()
  /** `versionId|holderKind|holderId` → pin; a lapsed lease no longer counts. */
  readonly pins = new Map<string, TeamFilePin>()
  /** Every request, in order: `METHOD path`. */
  readonly requests: string[] = []
  /** Answer like a server from before `access` on listings and requests across workspaces. */
  older = false
  /** Requests on one page of the list across workspaces. */
  requestPageSize = 50
  private readonly now: () => number
  private sequence = 0
  private readonly workspaceSeq = new Map<string, number>()
  private failures: { status: number; match?: RegExp; body?: object }[] = []
  private interruptions: { match: RegExp; act: () => void }[] = []

  constructor(options: FakeTeamFilesServerOptions) {
    this.orgId = options.orgId
    this.workspaces = options.workspaces
    this.userId = options.userId ?? "usr_fake000000000000000000"
    this.partSize = options.partSize ?? 16 * 1024 * 1024
    let clock = 1_000_000
    this.now = options.now ?? (() => (clock += 1))
  }

  currentSeq(workspaceId: string): number {
    return this.workspaceSeq.get(workspaceId) ?? 0
  }

  private nextSeq(workspaceId: string): number {
    const seq = this.currentSeq(workspaceId) + 1
    this.workspaceSeq.set(workspaceId, seq)
    return seq
  }

  /** The next `count` requests (matching `match`, when given) answer `status`. */
  failNext(count: number, status: number, match?: RegExp, body?: object): void {
    for (let index = 0; index < count; index++) this.failures.push({ status, match, body })
  }

  /** Somebody else acts just before the next request matching `match` is answered. */
  beforeNext(match: RegExp, act: () => void): void {
    this.interruptions.push({ match, act })
  }

  private id(prefix: string): string {
    this.sequence += 1
    return `${prefix}${String(this.sequence).padStart(4, "0")}`
  }

  /** A person's transport (any grant). */
  personTransport(): TeamFilesTransport {
    return {
      baseUrl: "https://collab.fake",
      kind: "person",
      request: (path, init = {}) => this.handle(path, init, null),
    }
  }

  /** A fetch that speaks for whoever's bearer it is given (for `tokenTransport`). */
  readonly fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const parsed = new URL(url)
    const headers = (init.headers ?? {}) as Record<string, string>
    const bearer = (headers.authorization ?? "").replace(/^Bearer\s+/i, "")
    return this.handle(`${parsed.pathname}${parsed.search}`, init, bearer || null)
  }

  /**
   * The collaboration server as a person's `CollabClient` meets it: a Logto
   * access token in `acceptedAccessTokens` exchanges for a grant at
   * `POST /v1/orgs/{org}/grants`, `GET /v1/orgs/{org}/workspaces` lists the
   * workspaces, and every other request goes to {@link fetch}.
   */
  readonly acceptedAccessTokens = new Set<string>()
  readonly collabFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const parsed = new URL(url)
    const method = (init.method ?? "GET").toUpperCase()
    const headers = (init.headers ?? {}) as Record<string, string>
    const bearer = (headers.authorization ?? "").replace(/^Bearer\s+/i, "")
    if (method === "POST" && parsed.pathname === `/v1/orgs/${this.orgId}/grants`) {
      this.requests.push(`${method} ${parsed.pathname}`)
      if (!this.acceptedAccessTokens.has(bearer)) return json({ error: "unauthorized" }, 401)
      return json({
        grant: `grant_${bearer}`,
        userId: this.userId,
        orgId: this.orgId,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })
    }
    if (bearer.startsWith("grant_") && !this.acceptedAccessTokens.has(bearer.slice(6))) {
      return json({ error: "unauthorized" }, 401)
    }
    if (method === "GET" && parsed.pathname === `/v1/orgs/${this.orgId}/workspaces`) {
      this.requests.push(`${method} ${parsed.pathname}`)
      const includeTeamFiles = (parsed.searchParams.get("include") ?? "")
        .split(",")
        .some((part) => part.trim() === "teamFiles")
      return json(
        this.workspaces.map((workspace) => ({
          id: workspace.id,
          name: workspace.name,
          orgId: this.orgId,
          createdAt: 0,
          updatedAt: 0,
          ...(includeTeamFiles && workspace.featureState !== undefined
            ? {
                workspaceRole: workspace.role ?? "member",
                teamFilesFeatureState: workspace.featureState,
              }
            : {}),
        }))
      )
    }
    if (method === "GET" && parsed.pathname === `/v1/orgs/${this.orgId}/audit-events`) {
      this.requests.push(`${method} ${parsed.pathname}${parsed.search}`)
      const ws = parsed.searchParams.get("workspaceId")
      const prefix = parsed.searchParams.get("actionPrefix")
      const limit = Number(parsed.searchParams.get("limit") ?? 100)
      const filtered = this.auditEvents
        .filter((e) => (!ws || e.workspaceId === ws) && (!prefix || e.action.startsWith(prefix)))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit)
      return json(filtered)
    }
    return this.fetch(url, init)
  }

  /**
   * A signed-in person's collaboration context over {@link collabFetch}, as
   * `resolveCurrentCollabContext` answers it (hook and component tests).
   */
  collabContext(accessToken = "logto-at"): CurrentCollabContext {
    // Playwright uses collabFetch directly. Only Jest needs the desktop WebSocket and database imports.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { CollabClient }: typeof import("@/lib/collab/client") = require("@/lib/collab/client")
    this.acceptedAccessTokens.add(accessToken)
    return {
      localAccountId: "acct_fake",
      orgId: this.orgId,
      userId: this.userId,
      client: new CollabClient({
        baseUrl: "https://collab.fake",
        accessToken: async () => accessToken,
        fetchImpl: this.collabFetch,
      }),
    }
  }

  /** Issue a token as the server would, returning its secret. */
  issueToken(workspaceId: string, scope: TeamFileTokenScope, name = "ci"): TokenRecord {
    const now = this.now()
    const record: TokenRecord = {
      secret: `cgtf_${this.id("secret")}`,
      token: {
        id: this.id("tft_"),
        workspaceId,
        issuedByUserId: this.userId,
        name,
        scope,
        expiresAt: now + 90 * 24 * 3600 * 1000,
        revokedAt: null,
        revokedByUserId: null,
        lastUsedAt: null,
        createdAt: now,
      },
    }
    this.tokens.set(record.token.id, record)
    return record
  }

  /** The live entry at a path, assembled. */
  live(workspaceId: string, path: string): TeamFileEntry | null {
    const key = teamPathKey(path)
    for (const record of this.entries.values()) {
      if (
        record.entry.workspaceId === workspaceId &&
        record.entry.trashedAt === null &&
        teamPathKey(record.entry.path) === key
      ) {
        return this.assemble(record)
      }
    }
    return null
  }

  /** The bytes of a live path's current version. */
  read(workspaceId: string, path: string): Uint8Array | null {
    const entry = this.live(workspaceId, path)
    return entry ? (this.blobs.get(entry.currentVersion.id) ?? null) : null
  }

  /** Put a file straight into the store (test setup). */
  seed(
    workspaceId: string,
    path: string,
    bytes: Uint8Array,
    mediaType = "text/plain",
    by: { method?: TeamFileVersion["uploadMethod"]; userId?: string | null } = {}
  ): TeamFileEntry {
    const committed = this.commit(
      workspaceId,
      normalizeTeamPath(path),
      bytes,
      mediaType,
      by.method ?? "person"
    )
    if (by.userId === undefined) return committed.entry
    // Someone else's upload: the version names them.
    committed.version.uploadedByUserId = by.userId
    return this.assemble(this.entries.get(committed.entry.id)!)
  }

  private assemble(record: EntryRecord): TeamFileEntry {
    const { currentVersionId, ...entry } = record.entry
    return { ...entry, currentVersion: this.versions.get(currentVersionId)! }
  }

  /** The live persistent folder at a path, if any. */
  liveFolder(workspaceId: string, path: string): TeamFileFolder | null {
    const key = teamPathKey(path)
    for (const folder of this.folders.values()) {
      if (
        folder.workspaceId === workspaceId &&
        folder.trashedAt === null &&
        teamPathKey(folder.path) === key
      ) {
        return folder
      }
    }
    return null
  }

  /** Ensure persistent ancestor folders exist for `path`; return immediate parent folderId. */
  ensureFolderChain(workspaceId: string, path: string): string | undefined {
    const segs = path.split("/")
    if (segs.length <= 1) return undefined
    let parentId: string | undefined
    let cur = ""
    const now = this.now()
    for (const seg of segs.slice(0, -1)) {
      cur = cur ? `${cur}/${seg}` : seg
      const existing = this.liveFolder(workspaceId, cur)
      if (existing) {
        cur = existing.path
        parentId = existing.id
      } else {
        const id = this.id("tff_")
        const folder: TeamFileFolder = {
          id,
          workspaceId,
          ...(parentId ? { parentFolderId: parentId } : {}),
          name: seg,
          path: cur,
          revision: 1,
          restricted: false,
          trashedAt: null,
          trashedByUserId: null,
          createdByUserId: this.userId,
          updatedByUserId: this.userId,
          createdAt: now,
          updatedAt: now,
        }
        this.folders.set(id, folder)
        parentId = id
      }
    }
    return parentId
  }

  /** Create a persistent folder in test setup. */
  seedFolder(
    workspaceId: string,
    path: string,
    options: { restricted?: boolean } = {}
  ): TeamFileFolder {
    const norm = normalizeTeamPath(path)
    const parentId = this.ensureFolderChain(workspaceId, norm)
    const now = this.now()
    const folder: TeamFileFolder = {
      id: this.id("tff_"),
      workspaceId,
      ...(parentId ? { parentFolderId: parentId } : {}),
      name: teamPathName(norm),
      path: norm,
      revision: 1,
      restricted: options.restricted ?? false,
      trashedAt: null,
      trashedByUserId: null,
      createdByUserId: this.userId,
      updatedByUserId: this.userId,
      createdAt: now,
      updatedAt: now,
    }
    this.folders.set(folder.id, folder)
    this.nextSeq(workspaceId)
    return folder
  }

  private isFolderRestrictedForCurrentUser(
    workspaceId: string,
    targetPath: string
  ): TeamFileFolder | null {
    const ws = this.workspaces.find((w) => w.id === workspaceId)
    if (ws?.role === "maintainer") return null
    const segs = targetPath.split("/")
    let deepestRestricted: TeamFileFolder | null = null
    let deepestIdx = -1
    const chain: TeamFileFolder[] = []
    let cur = ""
    for (let i = 0; i < segs.length; i++) {
      cur = cur ? `${cur}/${segs[i]}` : segs[i]!
      const f = this.liveFolder(workspaceId, cur)
      if (f) {
        chain.push(f)
        if (f.restricted) {
          deepestRestricted = f
          deepestIdx = chain.length - 1
        }
      }
    }
    if (!deepestRestricted) return null
    const now = this.now()
    const granted = [...this.grants.values()].some(
      (g) =>
        g.workspaceId === workspaceId &&
        g.granteeUserId === this.userId &&
        !g.revokedAt &&
        (!g.expiresAt || g.expiresAt > now) &&
        g.resourceKind === "folder" &&
        chain.some((f, idx) => idx >= deepestIdx && f.id === g.resourceId)
    )
    return granted ? null : deepestRestricted
  }

  /**
   * What gives somebody access at a path now, strongest first, as the server
   * decides it, and the restricted folder it is in. `id` is the file's or
   * folder's own.
   */
  private accessSources(
    workspaceId: string,
    userId: string,
    path: string,
    id?: string
  ): { sources: TeamFileAccessSource[]; restricted?: TeamFileFolder } {
    const now = this.now()
    const chain = path
      .split("/")
      .map((_, index, all) => this.liveFolder(workspaceId, all.slice(0, index + 1).join("/")))
      .filter((folder): folder is TeamFileFolder => Boolean(folder))
    const restricted = chain.filter((folder) => folder.restricted).at(-1)
    // Inside a restricted folder only what was granted there, or deeper, counts.
    const counting = restricted ? chain.slice(chain.indexOf(restricted)) : chain
    const workspace = this.workspaces.find((w) => w.id === workspaceId)
    const role =
      userId === this.userId ? (workspace?.role ?? "member") : workspace?.members?.[userId]
    const byRole = { maintainer: "manage", member: "write", viewer: "read" } as const
    const sources: TeamFileAccessSource[] = [...this.grants.values()]
      .filter(
        (grant) =>
          grant.workspaceId === workspaceId &&
          grant.granteeUserId === userId &&
          !grant.revokedAt &&
          (!grant.expiresAt || grant.expiresAt > now) &&
          (grant.resourceId === id || counting.some((folder) => folder.id === grant.resourceId))
      )
      .map((grant) => ({
        via: "grant",
        grantId: grant.id,
        resourceKind: grant.resourceKind,
        resourceId: grant.resourceId,
        path: (grant.resourceKind === "folder"
          ? this.folders.get(grant.resourceId)
          : this.entries.get(grant.resourceId)?.entry)!.path,
        access: grant.permission,
        ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
      }))
    if (role && (role === "maintainer" || restricted === undefined)) {
      sources.unshift({ via: "workspace", role, access: byRole[role] })
    }
    const strength = { manage: 3, write: 2, read: 1 }
    sources.sort((a, b) => strength[b.access] - strength[a.access])
    return { sources, ...(restricted ? { restricted } : {}) }
  }

  /** What the person may do at a path, and the restricted folder it is in. */
  private accessAt(
    workspaceId: string,
    path: string,
    id?: string
  ): { level: TeamFileAccess; restricted?: TeamFileFolder } {
    const { sources, restricted } = this.accessSources(workspaceId, this.userId, path, id)
    return { level: sources[0]?.access ?? "none", ...(restricted ? { restricted } : {}) }
  }

  /** What a listing shows and to whom: the files' sequence, the role, and the access that runs now. */
  private snapshotOf(workspaceId: string): string {
    const now = this.now()
    const held = [...this.grants.values()]
      .filter(
        (grant) =>
          grant.workspaceId === workspaceId &&
          grant.granteeUserId === this.userId &&
          !grant.revokedAt &&
          (!grant.expiresAt || grant.expiresAt > now)
      )
      .map((grant) => grant.id)
    const role = this.workspaces.find((w) => w.id === workspaceId)?.role ?? "member"
    return [this.currentSeq(workspaceId), role, ...held].join(".")
  }

  /** `access` as a listing carries it. */
  private accessField(workspaceId: string, path: string, id?: string): { access?: TeamFileAccess } {
    return this.older ? {} : { access: this.accessAt(workspaceId, path, id).level }
  }

  private listed(record: EntryRecord): TeamFileEntry {
    const { workspaceId, path, id } = record.entry
    return { ...this.assemble(record), ...this.accessField(workspaceId, path, id) }
  }

  private listedFolder(folder: TeamFileFolder): TeamFileFolder {
    return { ...folder, ...this.accessField(folder.workspaceId, folder.path, folder.id) }
  }

  /**
   * What the person may do with a resource; the folder that shuts them out, or
   * null when there is no such resource.
   */
  private accessTo(
    workspaceId: string,
    kind: TeamFileResourceKind,
    id: string
  ): TeamFileResourceAccess | TeamFileFolder | null {
    const path = kind === "folder" ? this.folders.get(id)?.path : this.entries.get(id)?.entry.path
    if (path === undefined) return null
    const { level, restricted } = this.accessAt(workspaceId, path, id)
    if (level === "none") return restricted!
    return {
      access: level,
      canShare: level === "manage" || (level === "write" && restricted === undefined),
      canManage: level === "manage",
      ...(restricted ? { restrictedFolderId: restricted.id } : {}),
    }
  }

  private defaultSettings(workspaceId: string): TeamFileSettings {
    let s = this.workspaceSettings.get(workspaceId)
    if (!s) {
      let byteCount = 0
      let objectCount = 0
      for (const rec of this.entries.values()) {
        if (rec.entry.workspaceId !== workspaceId) continue
        const ver = this.versions.get(rec.entry.currentVersionId)
        if (ver) {
          byteCount += ver.byteLength
          objectCount += 1
        }
      }
      s = {
        quotaBytes: null,
        effectiveQuotaBytes: 50 * 1024 * 1024 * 1024,
        defaultQuotaBytes: 50 * 1024 * 1024 * 1024,
        maxQuotaBytes: 1024 * 1024 * 1024 * 1024,
        retentionMode: "versions",
        retentionValue: 20,
        revision: 1,
        updatedByUserId: null,
        updatedAt: null,
        usage: { byteCount, objectCount, reservedBytes: 0 },
        maxFileBytes: 2 * 1024 * 1024 * 1024,
        enabled: true,
      }
      this.workspaceSettings.set(workspaceId, s)
    }
    return s
  }

  private recordAudit(workspaceId: string, action: string, source: Record<string, unknown>): void {
    this.auditEvents.push({
      id: this.id("aud_"),
      orgId: this.orgId,
      workspaceId,
      actorUserId: this.userId,
      targetUserId: null,
      invitationId: null,
      action,
      oldRole: null,
      newRole: null,
      reason: "team_files",
      requestId: this.id("req_"),
      grantId: null,
      source,
      createdAt: this.now(),
    })
  }

  private commit(
    workspaceId: string,
    path: string,
    bytes: Uint8Array,
    mediaType: string,
    method: TeamFileVersion["uploadMethod"],
    tokenId?: string
  ): { entry: TeamFileEntry; version: TeamFileVersion } {
    const now = this.now()
    const folderId = this.ensureFolderChain(workspaceId, path)
    const existing = this.live(workspaceId, path)
    const record = existing ? this.entries.get(existing.id)! : undefined
    const entryId = record?.entry.id ?? this.id("tfe_")
    const revision = (record?.entry.revision ?? 0) + 1
    const version: TeamFileVersion = {
      id: this.id("tfv_"),
      entryId,
      entryRevision: revision,
      byteLength: bytes.length,
      sha256: digest(bytes),
      mediaType,
      uploadedByUserId: this.userId,
      uploadMethod: method,
      ...(tokenId ? { tokenId } : {}),
      createdAt: now,
    }
    this.versions.set(version.id, version)
    this.blobs.set(version.id, bytes)
    const seq = this.nextSeq(workspaceId)
    if (record) {
      if (folderId) record.entry.folderId = folderId
      record.entry.currentVersionId = version.id
      record.entry.revision = revision
      record.entry.updatedAt = now
      record.changeSeq = seq
    } else {
      this.entries.set(entryId, {
        changeSeq: seq,
        entry: {
          id: entryId,
          workspaceId,
          ...(folderId ? { folderId } : {}),
          path,
          name: teamPathName(path),
          revision,
          trashedAt: null,
          trashedByUserId: null,
          createdByUserId: this.userId,
          updatedByUserId: this.userId,
          createdAt: now,
          updatedAt: now,
          currentVersionId: version.id,
        },
      })
    }
    return { entry: this.assemble(this.entries.get(entryId)!), version }
  }

  private precondition(
    workspaceId: string,
    path: string,
    fields: Record<string, unknown>
  ): Response | null {
    const live = this.live(workspaceId, path)
    const stated = [
      fields.mustNotExist === true,
      typeof fields.baseVersionId === "string",
      fields.force === true,
    ]
    if (stated.filter(Boolean).length !== 1) {
      return json({ error: "state the base: baseVersionId, mustNotExist or force" }, 422)
    }
    if (fields.mustNotExist === true && live) return conflict("exists", live)
    if (typeof fields.baseVersionId === "string") {
      if (!live) return conflict("missing")
      if (live.currentVersion.id !== fields.baseVersionId) return conflict("version_mismatch", live)
    }
    return null
  }

  private async handle(path: string, init: RequestInit, bearer: string | null): Promise<Response> {
    if (init.signal?.aborted) {
      throw init.signal.reason ?? new DOMException("The operation was aborted.", "AbortError")
    }
    const method = (init.method ?? "GET").toUpperCase()
    this.requests.push(`${method} ${path}`)
    const failure = this.failures.findIndex((f) => !f.match || f.match.test(`${method} ${path}`))
    if (failure >= 0) {
      const [{ status, body }] = this.failures.splice(failure, 1)
      return json(body ?? { error: "injected" }, status)
    }
    const interrupted = this.interruptions.findIndex((i) => i.match.test(`${method} ${path}`))
    if (interrupted >= 0) this.interruptions.splice(interrupted, 1)[0]!.act()
    const url = new URL(path, "https://collab.fake")
    let token: TokenRecord | null = null
    if (bearer?.startsWith("cgtf_")) {
      token = [...this.tokens.values()].find((t) => t.secret === bearer) ?? null
      if (!token || token.token.revokedAt !== null) return json({ error: "unauthorized" }, 401)
    }
    if (url.pathname === `/v1/orgs/${this.orgId}/team-files/token`) {
      if (!token) return json({ error: "forbidden", reason: "token_required" }, 403)
      const workspace = this.workspaces.find((w) => w.id === token.token.workspaceId)!
      return json({
        token: token.token,
        workspaceName: workspace.name,
        effectiveScope: token.token.scope,
      })
    }
    if (url.pathname === `/v1/orgs/${this.orgId}/team-files/search` && method === "GET") {
      if (token) return json({ error: "forbidden", reason: "person_required" }, 403)
      return this.search(null, url.searchParams)
    }
    if (url.pathname === `/v1/orgs/${this.orgId}/team-files/shared-with-me` && method === "GET") {
      if (token) return json({ error: "forbidden", reason: "person_required" }, 403)
      return this.sharedWithMeRoute(url.searchParams)
    }
    if (
      url.pathname === `/v1/orgs/${this.orgId}/team-files/access-requests` &&
      method === "GET" &&
      !this.older
    ) {
      if (token) return json({ error: "forbidden", reason: "person_required" }, 403)
      return this.orgAccessRequests(url.searchParams)
    }
    if (url.pathname === `/v1/orgs/${this.orgId}/team-files/recipients` && method === "GET") {
      if (token) return json({ error: "forbidden", reason: "person_required" }, 403)
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase()
      const limit = Number(url.searchParams.get("limit") ?? 50)
      const list = this.recipients
        .filter(
          (r) => !q || r.displayName.toLowerCase().includes(q) || r.userId.toLowerCase().includes(q)
        )
        .slice(0, limit)
      return json(list)
    }
    const match = url.pathname.match(
      new RegExp(`^/v1/orgs/${this.orgId}/workspaces/([^/]+)/team-files(/.*)?$`)
    )
    if (!match) return json({ error: "not found" }, 404)
    const workspaceId = decodeURIComponent(match[1])
    if (!this.workspaces.some((w) => w.id === workspaceId)) return json({ error: "not found" }, 404)
    if (token && token.token.workspaceId !== workspaceId)
      return json({ error: "unauthorized" }, 401)
    const rest = match[2] ?? ""
    // A pin changes no bytes: reading is enough (ADR-0262).
    const writes = method !== "GET" && !/^\/versions\/[^/]+\/pins(\/|$)/.test(rest)
    if (token && writes && token.token.scope === "read") {
      return json({ error: "forbidden", reason: "token_scope" }, 403)
    }
    const body = async (): Promise<Record<string, unknown>> => {
      const bytes = await bodyBytes(init)
      return bytes.length
        ? (JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>)
        : {}
    }
    const parts = rest.split("/").filter(Boolean).map(decodeURIComponent)

    if (rest === "" && method === "GET") return this.list(workspaceId, url.searchParams)
    if (rest === "/search" && method === "GET") return this.search(workspaceId, url.searchParams)
    if (rest === "/lookup" && method === "GET") {
      const pathNorm = normalizeTeamPath(url.searchParams.get("path") ?? "")
      const blocked = this.isFolderRestrictedForCurrentUser(workspaceId, pathNorm)
      if (blocked) return this.restrictedError(blocked)
      const entry = this.live(workspaceId, pathNorm)
      return entry ? json(entry) : json({ error: "not found" }, 404)
    }
    if (parts[0] === "uploads")
      return this.uploadRoute(workspaceId, parts, method, init, body, token)
    if (parts[0] === "entries" && parts[1]) {
      const record = this.entries.get(parts[1])
      if (!record || record.entry.workspaceId !== workspaceId)
        return json({ error: "not found" }, 404)
      return this.entryRoute(workspaceId, record, parts.slice(2), method, url, init, body)
    }
    if (parts[0] === "versions" && parts[1] && parts[2] === "pins") {
      return this.pinRoute(workspaceId, parts[1], parts.slice(3), method, body)
    }
    if (parts[0] === "folders" && rest !== "/folders/move" && rest !== "/folders/trash") {
      return this.folderRoute(workspaceId, parts.slice(1), method, url, body)
    }
    if (rest === "/access" && method === "GET") {
      if (token) return json({ error: "forbidden", reason: "person_required" }, 403)
      const access = this.accessTo(
        workspaceId,
        url.searchParams.get("resourceKind") as TeamFileResourceKind,
        url.searchParams.get("resourceId") ?? ""
      )
      if (access === null) return json({ error: "not found" }, 404)
      return "id" in access ? this.restrictedError(access) : json(access)
    }
    if (parts[0] === "access" && parts[1] === "people" && parts[2] && method === "GET") {
      if (token) return json({ error: "forbidden", reason: "person_required" }, 403)
      const kind = url.searchParams.get("resourceKind") as TeamFileResourceKind
      const id = url.searchParams.get("resourceId") ?? ""
      const mine = this.accessTo(workspaceId, kind, id)
      if (mine === null) return json({ error: "not found" }, 404)
      if ("id" in mine) return this.restrictedError(mine)
      if (!mine.canShare && !mine.canManage) {
        return json({ error: "forbidden", reason: "maintainer_required" }, 403)
      }
      const path = (kind === "folder" ? this.folders.get(id) : this.entries.get(id)?.entry)!.path
      const { sources } = this.accessSources(workspaceId, parts[2], path, id)
      return json({ userId: parts[2], access: sources[0]?.access ?? "none", sources })
    }
    if (parts[0] === "grants") {
      if (token) return json({ error: "forbidden", reason: "person_required" }, 403)
      return this.grantRoute(workspaceId, parts.slice(1), method, url, body)
    }
    if (parts[0] === "access-requests") {
      if (token) return json({ error: "forbidden", reason: "person_required" }, 403)
      return this.accessRequestRoute(workspaceId, parts.slice(1), method, url, body)
    }
    if (rest === "/settings") {
      if (method === "GET") return json(this.defaultSettings(workspaceId))
      if (method === "PUT") {
        if (token) return json({ error: "forbidden", reason: "person_required" }, 403)
        const fields = (await body()) as {
          quotaBytes?: number | null
          retentionMode?: TeamFileRetentionMode
          retentionValue?: number | null
          baseRevision?: number
        }
        const current = this.defaultSettings(workspaceId)
        if (typeof fields.baseRevision === "number" && fields.baseRevision !== current.revision) {
          return conflict("revision_mismatch")
        }
        const next: TeamFileSettings = {
          ...current,
          quotaBytes: fields.quotaBytes === undefined ? current.quotaBytes : fields.quotaBytes,
          effectiveQuotaBytes:
            fields.quotaBytes === undefined
              ? current.effectiveQuotaBytes
              : (fields.quotaBytes ?? current.defaultQuotaBytes),
          retentionMode: fields.retentionMode ?? current.retentionMode,
          retentionValue:
            fields.retentionValue === undefined ? current.retentionValue : fields.retentionValue,
          revision: current.revision + 1,
          updatedByUserId: this.userId,
          updatedAt: this.now(),
        }
        this.workspaceSettings.set(workspaceId, next)
        this.recordAudit(workspaceId, "workspace.teamFiles.settings.update", {
          quotaBytes: next.quotaBytes,
          retentionMode: next.retentionMode,
          retentionValue: next.retentionValue,
        })
        return json(next)
      }
    }
    if (rest === "/folders/move" && method === "POST") {
      const fields = (await body()) as { from: string; to: string; baseSeq?: number }
      const fromNorm = normalizeTeamPath(fields.from)
      const fromKey = teamPathKey(fromNorm)
      const target = normalizeTeamPath(fields.to)
      const targetKey = teamPathKey(target)
      const moving: EntryRecord[] = []
      let maxSeq = 0
      for (const record of this.entries.values()) {
        if (record.entry.workspaceId !== workspaceId || record.entry.trashedAt !== null) continue
        const key = teamPathKey(record.entry.path)
        if (!key.startsWith(`${fromKey}/`)) continue
        moving.push(record)
        maxSeq = Math.max(maxSeq, record.changeSeq)
      }
      if (typeof fields.baseSeq === "number" && maxSeq > fields.baseSeq) {
        return conflict("folder_changed")
      }
      // Canonicalize nested folder spelling from staying entries first.
      const folderSpellings = new Map<string, string>()
      for (const record of this.entries.values()) {
        if (record.entry.workspaceId !== workspaceId || record.entry.trashedAt !== null) continue
        if (moving.includes(record)) continue
        const parts = record.entry.path.split("/")
        for (let depth = 1; depth < parts.length; depth++) {
          const prefixPath = parts.slice(0, depth).join("/")
          const prefixKey = teamPathKey(prefixPath)
          if (!folderSpellings.has(prefixKey)) folderSpellings.set(prefixKey, parts[depth - 1]!)
        }
      }
      const fromSegments = fromNorm.split("/").length
      const targetParts = target.split("/")
      const targetPrefix = folderSpellings.get(targetKey)
      const canonicalTargetParts = targetParts.map((seg, idx) => {
        const key = teamPathKey(targetParts.slice(0, idx + 1).join("/"))
        return folderSpellings.get(key) ?? seg
      })
      const canonicalTarget = targetPrefix
        ? [...canonicalTargetParts.slice(0, -1), targetPrefix].join("/")
        : canonicalTargetParts.join("/")
      const seq = this.nextSeq(workspaceId)
      for (const record of moving) {
        const tailParts = record.entry.path.split("/").slice(fromSegments)
        const rebuilt: string[] = [...canonicalTarget.split("/")]
        for (let i = 0; i < tailParts.length - 1; i++) {
          const folderKey = teamPathKey([...rebuilt, tailParts[i]!].join("/"))
          const existingSpelling = folderSpellings.get(folderKey)
          const chosen = existingSpelling ?? tailParts[i]!
          if (!existingSpelling) folderSpellings.set(folderKey, chosen)
          rebuilt.push(chosen)
        }
        rebuilt.push(tailParts[tailParts.length - 1]!)
        record.entry.path = rebuilt.join("/")
        record.entry.name = teamPathName(record.entry.path)
        record.entry.revision += 1
        record.changeSeq = seq
      }
      return moving.length
        ? json({ path: canonicalTarget, moved: moving.length })
        : json({ error: "not found" }, 404)
    }
    if (rest === "/folders/trash" && method === "POST") {
      const fields = (await body()) as { path: string; baseSeq?: number }
      const folder = teamPathKey(normalizeTeamPath(String(fields.path)))
      const matched: EntryRecord[] = []
      let maxSeq = 0
      for (const record of this.entries.values()) {
        if (record.entry.workspaceId !== workspaceId || record.entry.trashedAt !== null) continue
        if (!teamPathKey(record.entry.path).startsWith(`${folder}/`)) continue
        matched.push(record)
        maxSeq = Math.max(maxSeq, record.changeSeq)
      }
      const listed = this.liveFolder(workspaceId, folder)
      if (listed) return this.folderRoute(workspaceId, [listed.id, "trash"], "POST", url, body)
      if (matched.length === 0) return json({ error: "not found" }, 404)
      if (typeof fields.baseSeq === "number" && maxSeq > fields.baseSeq) {
        return conflict("folder_changed")
      }
      const seq = this.nextSeq(workspaceId)
      const entryIds: string[] = []
      for (const record of matched) {
        record.entry.trashedAt = this.now()
        record.entry.trashedByUserId = this.userId
        record.entry.revision += 1
        record.changeSeq = seq
        entryIds.push(record.entry.id)
      }
      return json({ trashed: entryIds.length, entryIds })
    }
    if (rest === "/trash/summary" && method === "GET") {
      const refused = this.manageOnly(workspaceId, token)
      if (refused) return refused
      const { files, folders } = this.trashed(workspaceId)
      return json({
        files: files.length,
        folders: folders.length,
        pinned: files.filter((record) => this.isPinned(record.entry.id)).length,
        asOf: this.now(),
      })
    }
    if (rest === "/trash" && method === "DELETE") {
      const refused = this.manageOnly(workspaceId, token)
      if (refused) return refused
      const trashedBefore = Number(url.searchParams.get("trashedBefore") ?? NaN)
      if (Number.isNaN(trashedBefore)) {
        return json({ error: "state the moment: trashedBefore" }, 400)
      }
      const { files, folders } = this.trashed(workspaceId)
      const due = files.filter((record) => record.entry.trashedAt! <= trashedBefore)
      const doomed = due.filter((record) => !this.isPinned(record.entry.id))
      for (const record of doomed) this.entries.delete(record.entry.id)
      // A folder stays for what is still in it.
      const kept = this.trashed(workspaceId).files
      const emptied = folders.filter(
        (folder) =>
          folder.trashedAt! <= trashedBefore &&
          !kept.some((r) => this.wentWith(folder, r.entry.path, r.trashBatchId))
      )
      for (const folder of emptied) this.folders.delete(folder.id)
      if (doomed.length + emptied.length > 0) this.nextSeq(workspaceId)
      return json({
        purged: doomed.length,
        purgedFolders: emptied.length,
        skippedPinned: due.length - doomed.length,
      })
    }
    if (rest === "/trash" && method === "GET") {
      const inTrash = this.trashed(workspaceId)
      const trashed = inTrash.files
        .map((r) => this.listed(r))
        .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0))
      const trashedFolders = inTrash.folders
        .map((f) => ({
          ...this.listedFolder(f),
          entryCount: inTrash.files.filter((r) => this.wentWith(f, r.entry.path, r.trashBatchId))
            .length,
          folderCount: inTrash.folders.filter((o) => this.wentWith(f, o.path, o.trashBatchId))
            .length,
        }))
        .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0))
      const offset = Number(url.searchParams.get("cursor") ?? 0)
      const limit = Number(url.searchParams.get("limit") ?? 100)
      const next = offset + limit < trashed.length ? String(offset + limit) : undefined
      return json({
        items: trashed.slice(offset, offset + limit),
        ...(trashedFolders.length > 0 ? { folders: trashedFolders } : {}),
        ...(next ? { nextCursor: next } : {}),
      })
    }
    if (rest === "/tokens") {
      if (token) return json({ error: "forbidden", reason: "person_required" }, 403)
      if (method === "GET") {
        return json({
          tokens: [...this.tokens.values()]
            .filter((t) => t.token.workspaceId === workspaceId)
            .map((t) => t.token)
            .reverse(),
        })
      }
      const { name, scope, idempotencyKey } = (await body()) as {
        name: string
        scope: TeamFileTokenScope
        idempotencyKey?: string
      }
      if (idempotencyKey) {
        const existing = [...this.tokens.values()].find(
          (t) =>
            t.token.workspaceId === workspaceId &&
            t.token.issuedByUserId === this.userId &&
            t.idempotencyKey === idempotencyKey
        )
        if (existing) {
          return json(
            { error: "conflict", reason: "token_already_issued", token: existing.token },
            409
          )
        }
      }
      const issued = this.issueToken(workspaceId, scope, name)
      if (idempotencyKey) issued.idempotencyKey = idempotencyKey
      return json({ token: issued.token, secret: issued.secret }, 201)
    }
    if (parts[0] === "tokens" && parts[1] && method === "DELETE") {
      if (token) return json({ error: "forbidden", reason: "person_required" }, 403)
      const record = this.tokens.get(parts[1])
      if (!record) return json({ error: "not found" }, 404)
      record.token.revokedAt = this.now()
      record.token.revokedByUserId = this.userId
      return json(record.token)
    }
    return json({ error: "not found" }, 404)
  }

  private trashed(workspaceId: string): { files: EntryRecord[]; folders: TeamFileFolder[] } {
    return {
      files: [...this.entries.values()].filter(
        (record) => record.entry.workspaceId === workspaceId && record.entry.trashedAt !== null
      ),
      folders: [...this.folders.values()].filter(
        (folder) => folder.workspaceId === workspaceId && folder.trashedAt !== null
      ),
    }
  }

  /** Whether what is at `path` went to the Trash with `folder`, from inside it. */
  private wentWith(folder: TeamFileFolder, path: string, batchId: string | undefined): boolean {
    return (
      batchId !== undefined &&
      batchId === folder.trashBatchId &&
      teamPathKey(path).startsWith(`${teamPathKey(folder.path)}/`)
    )
  }

  private isPinned(entryId: string): boolean {
    return [...this.versions.values()].some(
      (version) => version.entryId === entryId && this.livePins(version.id).length > 0
    )
  }

  /** What only a Maintainer who is a person may do. */
  private manageOnly(workspaceId: string, token: TokenRecord | null): Response | null {
    if (token) return json({ error: "forbidden", reason: "person_required" }, 403)
    return this.workspaces.find((w) => w.id === workspaceId)?.role === "maintainer"
      ? null
      : json({ error: "forbidden", reason: "maintainer_required" }, 403)
  }

  /** Pins still within their lease, for one version. */
  livePins(versionId: string): TeamFilePin[] {
    const now = this.now()
    return [...this.pins.values()].filter(
      (pin) => pin.versionId === versionId && pin.expiresAt > now
    )
  }

  private async pinRoute(
    workspaceId: string,
    versionId: string,
    rest: string[],
    method: string,
    body: () => Promise<Record<string, unknown>>
  ): Promise<Response> {
    const version = this.versions.get(versionId)
    const owner = version ? this.entries.get(version.entryId) : undefined
    if (!owner || owner.entry.workspaceId !== workspaceId) return json({ error: "not found" }, 404)
    if (rest.length === 0 && method === "POST") {
      const fields = await body()
      const holderId = String(fields.holderId ?? "")
      const ttl = fields.ttlMs === undefined ? 86_400_000 : Number(fields.ttlMs)
      if (!holderId || fields.holderKind !== "run") return json({ error: "bad pin" }, 422)
      if (!(ttl >= 60_000 && ttl <= 7 * 86_400_000)) return json({ error: "ttlMs" }, 422)
      const key = `${versionId}|run|${holderId}`
      const now = this.now()
      const existing = this.pins.get(key)
      const pin: TeamFilePin = existing
        ? { ...existing, expiresAt: Math.max(existing.expiresAt, now + ttl) }
        : {
            versionId,
            holderKind: "run",
            holderId,
            createdByUserId: this.userId,
            createdAt: now,
            expiresAt: now + ttl,
          }
      this.pins.set(key, pin)
      return json(pin, 201)
    }
    if (rest[0] === "run" && rest[1] && method === "DELETE") {
      const key = `${versionId}|run|${rest[1]}`
      if (!this.pins.has(key)) return json({ error: "not found" }, 404)
      this.pins.delete(key)
      return json(null, 204)
    }
    return json({ error: "not found" }, 404)
  }

  private restrictedError(folder: TeamFileFolder): Response {
    return json(
      {
        error: "forbidden",
        reason: "restricted_folder",
        resourceKind: "folder",
        resourceId: folder.id,
        ...(this.older ? {} : { resourcePath: folder.path }),
        canRequestAccess: true,
      },
      403
    )
  }

  private folderListItem(workspaceId: string, name: string, folderPath: string): TeamFileListItem {
    const persisted = this.liveFolder(workspaceId, folderPath)
    if (!persisted) {
      return {
        kind: "folder",
        name,
        path: folderPath,
        ...this.accessField(workspaceId, folderPath),
      }
    }
    const blocked = this.isFolderRestrictedForCurrentUser(workspaceId, persisted.path)
    return {
      kind: "folder",
      name: persisted.name,
      path: persisted.path,
      id: persisted.id,
      ...(persisted.parentFolderId ? { parentFolderId: persisted.parentFolderId } : {}),
      revision: persisted.revision,
      restricted: persisted.restricted,
      canAccess: !blocked,
      ...this.accessField(workspaceId, persisted.path, persisted.id),
    }
  }

  private list(workspaceId: string, params: URLSearchParams): Response {
    const snapshotSeq = this.currentSeq(workspaceId)
    const rawCursor = params.get("cursor")
    const place = this.accessField(workspaceId, normalizeTeamFolder(params.get("prefix") ?? ""))
    const snapshot = this.older ? undefined : this.snapshotOf(workspaceId)
    if (!rawCursor && snapshot !== undefined && params.get("since") === snapshot) {
      return json({ items: [], snapshotSeq, snapshot, ...place, unchanged: true })
    }
    let cursorKey: string | null = null
    let cursorSeq = snapshotSeq
    if (rawCursor) {
      const parsed = /^v1:(\d+):(.+)$/.exec(rawCursor)
      if (parsed) {
        cursorSeq = Number(parsed[1])
        cursorKey = parsed[2]!
      } else {
        return json({ error: "invalid cursor" }, 422)
      }
    }
    const prefix = normalizeTeamFolder(params.get("prefix") ?? "")
    if (prefix) {
      const blocked = this.isFolderRestrictedForCurrentUser(workspaceId, prefix)
      if (blocked) return this.restrictedError(blocked)
    }
    const here = prefix && !this.older ? this.liveFolder(workspaceId, prefix) : null
    const prefixKey = prefix ? `${teamPathKey(prefix)}/` : ""
    const recursive = params.get("recursive") === "true"
    const foldersOnly = params.get("foldersOnly") === "true"
    const view = params.get("view") ?? "all"
    const items = new Map<string, { item: TeamFileListItem; seq: number }>()
    for (const record of this.entries.values()) {
      const { entry } = record
      if (entry.workspaceId !== workspaceId || entry.trashedAt !== null) continue
      // The server's view filter on the current version (`team_files_store.rs`).
      const current = this.versions.get(entry.currentVersionId)!
      const agent = current.uploadMethod === "agent"
      const mine = current.uploadedByUserId === this.userId
      if (view === "mine" && (!mine || agent)) continue
      if (view === "others" && (mine || agent)) continue
      if (view === "agent" && !agent) continue
      const key = teamPathKey(entry.path)
      if (!key.startsWith(prefixKey)) continue
      const below = entry.path.slice(prefixKey.length)
      if (recursive || !below.includes("/")) {
        if (foldersOnly) continue
        if (recursive && this.isFolderRestrictedForCurrentUser(workspaceId, entry.path)) continue
        items.set(key, { item: { kind: "file", ...this.listed(record) }, seq: record.changeSeq })
      } else {
        const name = below.slice(0, below.indexOf("/"))
        const folderPath = prefix ? `${prefix}/${name}` : name
        const folderKey = teamPathKey(folderPath)
        const existing = items.get(folderKey)
        const maxSeq = Math.max(existing?.seq ?? 0, record.changeSeq)
        items.set(folderKey, {
          item: existing?.item ?? this.folderListItem(workspaceId, name, folderPath),
          seq: maxSeq,
        })
      }
    }
    if (!recursive && (view === "all" || foldersOnly)) {
      for (const folder of this.folders.values()) {
        if (folder.workspaceId !== workspaceId || folder.trashedAt !== null) continue
        const key = teamPathKey(folder.path)
        if (!key.startsWith(prefixKey)) continue
        const below = folder.path.slice(prefixKey.length)
        if (!below || below.includes("/")) continue
        if (!items.has(key)) {
          items.set(key, {
            item: this.folderListItem(workspaceId, folder.name, folder.path),
            seq: snapshotSeq,
          })
        }
      }
    }
    const sorted = [...items.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    const limit = Number(params.get("limit") ?? 200)
    const after = cursorKey ? sorted.filter(([key]) => key > cursorKey!) : sorted
    const changedBeforeCursor = cursorKey
      ? sorted
          .filter(([key, value]) => key <= cursorKey! && value.seq > cursorSeq)
          .map(([, value]) => value.item)
      : []
    const page = after.slice(0, limit)
    return json({
      items: page.map(([, value]) => value.item),
      snapshotSeq,
      snapshot,
      ...place,
      ...(here ? { folder: this.listedFolder(here) } : {}),
      ...(after.length > limit
        ? { nextCursor: `v1:${cursorSeq}:${page[page.length - 1]![0]}` }
        : {}),
      ...(changedBeforeCursor.length > 0 ? { changedBeforeCursor } : {}),
    })
  }

  private async folderRoute(
    workspaceId: string,
    rest: string[],
    method: string,
    url: URL,
    body: () => Promise<Record<string, unknown>>
  ): Promise<Response> {
    if (rest.length === 0 && method === "POST") {
      const fields = (await body()) as { path?: string; restricted?: boolean }
      const norm = normalizeTeamPath(String(fields.path ?? ""))
      if (this.liveFolder(workspaceId, norm) || this.live(workspaceId, norm)) {
        return conflict("exists")
      }
      const parentId = this.ensureFolderChain(workspaceId, norm)
      const now = this.now()
      const folder: TeamFileFolder = {
        id: this.id("tff_"),
        workspaceId,
        ...(parentId ? { parentFolderId: parentId } : {}),
        name: teamPathName(norm),
        path: norm,
        revision: 1,
        restricted: Boolean(fields.restricted),
        trashedAt: null,
        trashedByUserId: null,
        createdByUserId: this.userId,
        updatedByUserId: this.userId,
        createdAt: now,
        updatedAt: now,
      }
      this.folders.set(folder.id, folder)
      this.nextSeq(workspaceId)
      if (folder.restricted) {
        this.recordAudit(workspaceId, "workspace.teamFiles.folder.restrict", {
          folderId: folder.id,
          restricted: true,
        })
      }
      return json(folder, 201)
    }
    const folderId = rest[0]
    if (!folderId) return json({ error: "not found" }, 404)
    const folder = this.folders.get(folderId)
    if (!folder || folder.workspaceId !== workspaceId) return json({ error: "not found" }, 404)

    if (rest.length === 1 && method === "GET") {
      const blocked = this.isFolderRestrictedForCurrentUser(workspaceId, folder.path)
      if (blocked) return this.restrictedError(blocked)
      return json(folder)
    }

    if (rest.length === 1 && method === "PATCH") {
      const fields = (await body()) as {
        path?: string
        restricted?: boolean
        baseRevision?: number
      }
      if (typeof fields.baseRevision === "number" && fields.baseRevision !== folder.revision) {
        return json({ error: "conflict", reason: "revision_mismatch", folder }, 409)
      }
      if (typeof fields.path === "string") {
        const target = normalizeTeamPath(fields.path)
        const oldKey = teamPathKey(folder.path)
        const newKey = teamPathKey(target)
        if (newKey === oldKey || newKey.startsWith(`${oldKey}/`)) {
          if (newKey.startsWith(`${oldKey}/`)) return conflict("into_itself")
        } else {
          const clashFolder = this.liveFolder(workspaceId, target)
          if (clashFolder && clashFolder.id !== folder.id) return conflict("exists")
          if (this.live(workspaceId, target)) return conflict("exists")
        }
        const parentId = this.ensureFolderChain(workspaceId, target)
        const oldPrefix = folder.path
        folder.path = target
        folder.name = teamPathName(target)
        if (parentId) folder.parentFolderId = parentId
        else delete folder.parentFolderId
        for (const sub of this.folders.values()) {
          if (sub.workspaceId !== workspaceId || sub.id === folder.id || sub.trashedAt !== null) {
            continue
          }
          if (teamPathKey(sub.path).startsWith(`${oldKey}/`)) {
            sub.path = `${target}${sub.path.slice(oldPrefix.length)}`
            sub.name = teamPathName(sub.path)
            sub.revision += 1
          }
        }
        const seq = this.nextSeq(workspaceId)
        for (const rec of this.entries.values()) {
          if (rec.entry.workspaceId !== workspaceId || rec.entry.trashedAt !== null) continue
          if (teamPathKey(rec.entry.path).startsWith(`${oldKey}/`)) {
            rec.entry.path = `${target}${rec.entry.path.slice(oldPrefix.length)}`
            rec.entry.name = teamPathName(rec.entry.path)
            rec.entry.revision += 1
            rec.changeSeq = seq
          }
        }
      }
      if (typeof fields.restricted === "boolean" && fields.restricted !== folder.restricted) {
        folder.restricted = fields.restricted
        this.recordAudit(workspaceId, "workspace.teamFiles.folder.restrict", {
          folderId: folder.id,
          restricted: folder.restricted,
        })
      }
      folder.revision += 1
      folder.updatedByUserId = this.userId
      folder.updatedAt = this.now()
      this.nextSeq(workspaceId)
      return json(folder)
    }

    if (rest[1] === "trash" && method === "POST") {
      const fields = (await body()) as { baseRevision?: number; baseSeq?: number }
      if (typeof fields.baseRevision === "number" && fields.baseRevision !== folder.revision) {
        return json({ error: "conflict", reason: "revision_mismatch", folder }, 409)
      }
      const key = teamPathKey(folder.path)
      const matched: EntryRecord[] = []
      let maxSeq = 0
      for (const rec of this.entries.values()) {
        if (rec.entry.workspaceId !== workspaceId || rec.entry.trashedAt !== null) continue
        if (!teamPathKey(rec.entry.path).startsWith(`${key}/`)) continue
        matched.push(rec)
        maxSeq = Math.max(maxSeq, rec.changeSeq)
      }
      if (typeof fields.baseSeq === "number" && maxSeq > fields.baseSeq) {
        return conflict("folder_changed")
      }
      const now = this.now()
      const batchId = this.id("trb_")
      const seq = this.nextSeq(workspaceId)
      folder.trashedAt = now
      folder.trashedByUserId = this.userId
      folder.trashBatchId = batchId
      folder.revision += 1
      for (const sub of this.folders.values()) {
        if (sub.workspaceId !== workspaceId || sub.id === folder.id || sub.trashedAt !== null) {
          continue
        }
        if (teamPathKey(sub.path).startsWith(`${key}/`)) {
          sub.trashedAt = now
          sub.trashedByUserId = this.userId
          sub.trashBatchId = batchId
          sub.revision += 1
        }
      }
      const entryIds: string[] = []
      for (const rec of matched) {
        rec.entry.trashedAt = now
        rec.entry.trashedByUserId = this.userId
        rec.entry.revision += 1
        rec.trashBatchId = batchId
        rec.changeSeq = seq
        entryIds.push(rec.entry.id)
      }
      return json({
        trashed: entryIds.length,
        entryIds,
        folderId: folder.id,
        trashBatchId: batchId,
      })
    }

    if (rest[1] === "restore" && method === "POST") {
      const fields = (await body()) as { path?: string; baseRevision?: number }
      if (typeof fields.baseRevision === "number" && fields.baseRevision !== folder.revision) {
        return json({ error: "conflict", reason: "revision_mismatch", folder }, 409)
      }
      if (folder.trashedAt === null) {
        return json({ error: "conflict", reason: "not_trashed", folder }, 409)
      }
      const target = fields.path ? normalizeTeamPath(fields.path) : folder.path
      if (this.liveFolder(workspaceId, target) || this.live(workspaceId, target)) {
        return conflict("path_occupied")
      }
      const oldPrefix = folder.path
      const oldKey = teamPathKey(oldPrefix)
      const batchId = folder.trashBatchId
      const parentId = this.ensureFolderChain(workspaceId, target)
      folder.path = target
      folder.name = teamPathName(target)
      if (parentId) folder.parentFolderId = parentId
      else delete folder.parentFolderId
      folder.trashedAt = null
      folder.trashedByUserId = null
      delete folder.trashBatchId
      folder.revision += 1
      folder.updatedAt = this.now()
      for (const sub of this.folders.values()) {
        if (sub.workspaceId !== workspaceId || sub.id === folder.id || sub.trashedAt === null) {
          continue
        }
        if (sub.trashBatchId === batchId && teamPathKey(sub.path).startsWith(`${oldKey}/`)) {
          sub.path = `${target}${sub.path.slice(oldPrefix.length)}`
          sub.name = teamPathName(sub.path)
          sub.trashedAt = null
          sub.trashedByUserId = null
          delete sub.trashBatchId
          sub.revision += 1
        }
      }
      const seq = this.nextSeq(workspaceId)
      const entryIds: string[] = []
      for (const rec of this.entries.values()) {
        if (rec.entry.workspaceId !== workspaceId || rec.entry.trashedAt === null) continue
        if (rec.trashBatchId !== batchId) continue
        if (!teamPathKey(rec.entry.path).startsWith(`${oldKey}/`)) continue
        const nextPath = `${target}${rec.entry.path.slice(oldPrefix.length)}`
        if (this.live(workspaceId, nextPath)) return conflict("path_occupied")
        rec.entry.path = nextPath
        rec.entry.name = teamPathName(nextPath)
        rec.entry.trashedAt = null
        rec.entry.trashedByUserId = null
        delete rec.trashBatchId
        rec.entry.revision += 1
        rec.changeSeq = seq
        entryIds.push(rec.entry.id)
      }
      return json({
        folder,
        restoredEntries: entryIds.length,
        entryIds,
      })
    }

    if (rest.length === 1 && method === "DELETE") {
      if (folder.trashedAt === null) {
        return json({ error: "conflict", reason: "not_trashed", folder }, 409)
      }
      const baseRev = url.searchParams.get("baseRevision")
      if (baseRev !== null && Number(baseRev) !== folder.revision) {
        return json({ error: "conflict", reason: "revision_mismatch", folder }, 409)
      }
      const key = teamPathKey(folder.path)
      let purgedEntries = 0
      for (const [id, rec] of [...this.entries.entries()]) {
        if (rec.entry.workspaceId !== workspaceId || rec.entry.trashedAt === null) continue
        if (rec.trashBatchId !== folder.trashBatchId) continue
        if (!teamPathKey(rec.entry.path).startsWith(`${key}/`)) continue
        if (this.isPinned(id)) return conflict("pinned", this.assemble(rec))
        this.entries.delete(id)
        purgedEntries += 1
      }
      for (const [id, sub] of [...this.folders.entries()]) {
        if (sub.workspaceId !== workspaceId || sub.trashedAt === null) continue
        const wentWith = sub.trashBatchId === folder.trashBatchId
        if (id === folder.id || (wentWith && teamPathKey(sub.path).startsWith(`${key}/`))) {
          this.folders.delete(id)
        }
      }
      this.nextSeq(workspaceId)
      this.recordAudit(workspaceId, "workspace.teamFiles.folder.purge", {
        folderId: folder.id,
        purgedEntries,
      })
      return json({ folder, purgedEntries })
    }

    return json({ error: "not found" }, 404)
  }

  private async grantRoute(
    workspaceId: string,
    rest: string[],
    method: string,
    url: URL,
    body: () => Promise<Record<string, unknown>>
  ): Promise<Response> {
    if (rest.length === 0 && method === "GET") {
      const resourceKind = url.searchParams.get("resourceKind") as TeamFileResourceKind | null
      const resourceId = url.searchParams.get("resourceId")
      const now = this.now()
      const list = [...this.grants.values()].filter(
        (g) =>
          g.workspaceId === workspaceId &&
          !g.revokedAt &&
          (!g.expiresAt || g.expiresAt > now) &&
          (!resourceKind || g.resourceKind === resourceKind) &&
          (!resourceId || g.resourceId === resourceId)
      )
      return json(list)
    }
    if (rest.length === 0 && method === "POST") {
      const fields = (await body()) as {
        resourceKind: TeamFileResourceKind
        resourceId: string
        granteeUserId: string
        permission: TeamFileGrantPermission
        expiresAt?: number
      }
      const access = this.accessTo(workspaceId, fields.resourceKind, fields.resourceId)
      if (access === null) return json({ error: "not found" }, 404)
      if ("id" in access) return this.restrictedError(access)
      if (!access.canShare) {
        return json({ error: "forbidden", reason: "maintainer_required" }, 403)
      }
      const existing = [...this.grants.values()].find(
        (g) =>
          g.workspaceId === workspaceId &&
          g.resourceKind === fields.resourceKind &&
          g.resourceId === fields.resourceId &&
          g.granteeUserId === fields.granteeUserId &&
          !g.revokedAt
      )
      const now = this.now()
      if (existing) {
        existing.permission = fields.permission
        if (fields.expiresAt !== undefined) existing.expiresAt = fields.expiresAt
        else delete existing.expiresAt
        this.recordAudit(workspaceId, "workspace.teamFiles.grant.create", {
          grantId: existing.id,
          granteeUserId: existing.granteeUserId,
          permission: existing.permission,
        })
        return json(existing, 201)
      }
      const grant: TeamFileGrant = {
        id: this.id("tfg_"),
        workspaceId,
        resourceKind: fields.resourceKind,
        resourceId: fields.resourceId,
        granteeUserId: fields.granteeUserId,
        permission: fields.permission,
        grantedByUserId: this.userId,
        grantedAt: now,
        ...(fields.expiresAt !== undefined ? { expiresAt: fields.expiresAt } : {}),
      }
      this.grants.set(grant.id, grant)
      this.recordAudit(workspaceId, "workspace.teamFiles.grant.create", {
        grantId: grant.id,
        granteeUserId: grant.granteeUserId,
        permission: grant.permission,
      })
      return json(grant, 201)
    }
    if (rest.length === 1 && method === "DELETE") {
      const grant = this.grants.get(rest[0]!)
      if (!grant || grant.workspaceId !== workspaceId) return json({ error: "not found" }, 404)
      const role = this.workspaces.find((w) => w.id === workspaceId)?.role ?? "member"
      if (role !== "maintainer" && grant.grantedByUserId !== this.userId) {
        return json({ error: "forbidden", reason: "maintainer_required" }, 403)
      }
      grant.revokedAt = this.now()
      grant.revokedByUserId = this.userId
      this.recordAudit(workspaceId, "workspace.teamFiles.grant.revoke", {
        grantId: grant.id,
        granteeUserId: grant.granteeUserId,
      })
      return json(grant)
    }
    return json({ error: "not found" }, 404)
  }

  /** A request with what has become of its resource and of the access it gave. */
  private describeRequest(request: TeamFileAccessRequest): TeamFileAccessRequest {
    if (this.older) return request
    const workspace = this.workspaces.find((w) => w.id === request.workspaceId)
    const resource =
      request.resourceKind === "folder"
        ? this.folders.get(request.resourceId)
        : this.entries.get(request.resourceId)?.entry
    const grant = request.grantId ? this.grants.get(request.grantId) : undefined
    return {
      ...request,
      ...(workspace ? { workspaceName: workspace.name } : {}),
      ...(resource ? { resourcePath: resource.path } : {}),
      ...(resource && resource.trashedAt !== null ? { resourceTrashed: true } : {}),
      ...(grant
        ? {
            grant: {
              permission: grant.permission,
              ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
              ...(grant.revokedAt ? { revokedAt: grant.revokedAt } : {}),
            },
          }
        : {}),
    }
  }

  private orgAccessRequests(params: URLSearchParams): Response {
    const mine = params.get("mine") === "true"
    const status = params.get("status")
    const maintains = (id: string) =>
      this.workspaces.find((w) => w.id === id)?.role === "maintainer"
    const requests = [...this.accessRequests.values()]
      .filter((r) => (mine ? r.requesterUserId === this.userId : maintains(r.workspaceId)))
      .filter((r) => !status || r.status === status)
      .sort((a, b) => (mine ? b.createdAt - a.createdAt : a.createdAt - b.createdAt))
      .map((r) => this.describeRequest(r))
    const offset = Number(params.get("cursor") ?? 0)
    const end = offset + this.requestPageSize
    return json({
      requests: requests.slice(offset, end),
      total: requests.length,
      nextCursor: end < requests.length ? String(end) : null,
    })
  }

  private async accessRequestRoute(
    workspaceId: string,
    rest: string[],
    method: string,
    url: URL,
    body: () => Promise<Record<string, unknown>>
  ): Promise<Response> {
    if (rest.length === 0 && method === "GET") {
      const status = url.searchParams.get("status")
      const list = [...this.accessRequests.values()]
        .filter((r) => r.workspaceId === workspaceId && (!status || r.status === status))
        // Everybody else sees only what they asked for themselves.
        .filter(
          (r) =>
            r.requesterUserId === this.userId ||
            this.workspaces.find((w) => w.id === workspaceId)?.role === "maintainer"
        )
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((r) => this.describeRequest(r))
      return json(list)
    }
    if (rest.length === 0 && method === "POST") {
      const fields = (await body()) as {
        resourceKind: TeamFileResourceKind
        resourceId: string
        requestedPermission?: TeamFileGrantPermission
        reason?: string
      }
      const dup = [...this.accessRequests.values()].find(
        (r) =>
          r.workspaceId === workspaceId &&
          r.resourceKind === fields.resourceKind &&
          r.resourceId === fields.resourceId &&
          r.requesterUserId === this.userId &&
          r.status === "pending"
      )
      if (dup) {
        return json({ error: "conflict", reason: "access_request_exists", request: dup }, 409)
      }
      const resourcePath =
        fields.resourceKind === "folder"
          ? this.folders.get(fields.resourceId)?.path
          : this.entries.get(fields.resourceId)?.entry.path
      const now = this.now()
      const request: TeamFileAccessRequest = {
        id: this.id("tfr_"),
        workspaceId,
        resourceKind: fields.resourceKind,
        resourceId: fields.resourceId,
        ...(resourcePath ? { resourcePath } : {}),
        requesterUserId: this.userId,
        requestedPermission: fields.requestedPermission ?? "read",
        reason: fields.reason ?? "",
        status: "pending",
        createdAt: now,
        updatedAt: now,
      }
      this.accessRequests.set(request.id, request)
      this.recordAudit(workspaceId, "workspace.teamFiles.accessRequest.create", {
        requestId: request.id,
        resourceKind: request.resourceKind,
        resourceId: request.resourceId,
      })
      return json(request, 201)
    }
    if (rest.length === 2 && rest[1] === "review" && method === "POST") {
      const request = this.accessRequests.get(rest[0]!)
      if (!request || request.workspaceId !== workspaceId) return json({ error: "not found" }, 404)
      const fields = (await body()) as {
        decision: "approve" | "deny"
        permission?: TeamFileGrantPermission
        expiresAt?: number
        note?: string
      }
      const now = this.now()
      request.status = fields.decision === "approve" ? "approved" : "denied"
      request.reviewedByUserId = this.userId
      request.reviewedAt = now
      if (fields.note !== undefined) request.reviewNote = fields.note
      request.updatedAt = now
      let grant: TeamFileGrant | undefined
      if (fields.decision === "approve") {
        grant = {
          id: this.id("tfg_"),
          workspaceId,
          resourceKind: request.resourceKind,
          resourceId: request.resourceId,
          granteeUserId: request.requesterUserId,
          permission: fields.permission ?? request.requestedPermission,
          grantedByUserId: this.userId,
          grantedAt: now,
          ...(fields.expiresAt !== undefined ? { expiresAt: fields.expiresAt } : {}),
        }
        this.grants.set(grant.id, grant)
        request.grantId = grant.id
        if (!this.older) {
          request.grantedPermission = grant.permission
          if (grant.expiresAt !== undefined) request.grantedExpiresAt = grant.expiresAt
        }
      }
      this.recordAudit(
        workspaceId,
        fields.decision === "approve"
          ? "workspace.teamFiles.accessRequest.approve"
          : "workspace.teamFiles.accessRequest.deny",
        { requestId: request.id, decision: fields.decision }
      )
      return json({ request, ...(grant ? { grant } : {}) })
    }
    return json({ error: "not found" }, 404)
  }

  private search(workspaceId: string | null, params: URLSearchParams): Response {
    const q = (params.get("q") ?? "").trim().toLowerCase()
    if (!q) return json({ items: [] })
    const folderId = params.get("folderId")
    const folderPrefixKey = folderId
      ? (() => {
          const f = this.folders.get(folderId)
          return f ? `${teamPathKey(f.path)}/` : null
        })()
      : null
    const limit = Number(params.get("limit") ?? 50)
    const offset = Number(params.get("cursor") ?? 0)
    const hits: TeamFileSearchHit[] = []
    for (const folder of this.folders.values()) {
      if (workspaceId && folder.workspaceId !== workspaceId) continue
      if (folder.trashedAt !== null) continue
      if (folderPrefixKey && !teamPathKey(folder.path).startsWith(folderPrefixKey)) continue
      if (this.isFolderRestrictedForCurrentUser(folder.workspaceId, folder.path)) continue
      const inName = folder.name.toLowerCase().includes(q)
      const inPath = folder.path.toLowerCase().includes(q)
      if (!inName && !inPath) continue
      const ws = this.workspaces.find((w) => w.id === folder.workspaceId)
      hits.push({
        workspaceId: folder.workspaceId,
        ...(ws ? { workspaceName: ws.name } : {}),
        kind: "folder",
        folder: this.listedFolder(folder),
        matchField: inName ? "name" : "path",
      })
    }
    for (const rec of this.entries.values()) {
      if (workspaceId && rec.entry.workspaceId !== workspaceId) continue
      if (rec.entry.trashedAt !== null) continue
      if (folderPrefixKey && !teamPathKey(rec.entry.path).startsWith(folderPrefixKey)) continue
      if (this.isFolderRestrictedForCurrentUser(rec.entry.workspaceId, rec.entry.path)) continue
      const inName = rec.entry.name.toLowerCase().includes(q)
      const inPath = rec.entry.path.toLowerCase().includes(q)
      if (!inName && !inPath) continue
      const ws = this.workspaces.find((w) => w.id === rec.entry.workspaceId)
      hits.push({
        workspaceId: rec.entry.workspaceId,
        ...(ws ? { workspaceName: ws.name } : {}),
        kind: "entry",
        entry: this.listed(rec),
        matchField: inName ? "name" : "path",
      })
    }
    const page = hits.slice(offset, offset + limit)
    const nextCursor = offset + limit < hits.length ? String(offset + limit) : undefined
    return json({ items: page, ...(nextCursor ? { nextCursor } : {}) })
  }

  private sharedWithMeRoute(params: URLSearchParams): Response {
    const now = this.now()
    const limit = Number(params.get("limit") ?? 50)
    const offset = Number(params.get("cursor") ?? 0)
    const items: TeamFileSharedItem[] = []
    for (const grant of this.grants.values()) {
      if (grant.granteeUserId !== this.userId) continue
      if (grant.revokedAt || (grant.expiresAt && grant.expiresAt <= now)) continue
      const ws = this.workspaces.find((w) => w.id === grant.workspaceId)
      if (grant.resourceKind === "entry") {
        const rec = this.entries.get(grant.resourceId)
        if (!rec || rec.entry.trashedAt !== null) continue
        items.push({
          workspaceId: grant.workspaceId,
          ...(ws ? { workspaceName: ws.name } : {}),
          grant,
          entry: this.listed(rec),
        })
      } else {
        const folder = this.folders.get(grant.resourceId)
        if (!folder || folder.trashedAt !== null) continue
        items.push({
          workspaceId: grant.workspaceId,
          ...(ws ? { workspaceName: ws.name } : {}),
          grant,
          folder: this.listedFolder(folder),
        })
      }
    }
    items.sort((a, b) => b.grant.grantedAt - a.grant.grantedAt)
    const page = items.slice(offset, offset + limit)
    const nextCursor = offset + limit < items.length ? String(offset + limit) : undefined
    return json({ items: page, ...(nextCursor ? { nextCursor } : {}) })
  }

  private async uploadRoute(
    workspaceId: string,
    parts: string[],
    method: string,
    init: RequestInit,
    body: () => Promise<Record<string, unknown>>,
    token: TokenRecord | null
  ): Promise<Response> {
    if (parts.length === 1 && method === "POST") {
      const request = await body()
      const path = normalizeTeamPath(String(request.path))
      const key = String(request.idempotencyKey)
      const existing = [...this.uploads.values()].find((u) => u.upload.idempotencyKey === key)
      if (existing) return json(this.view(existing), 201)
      const refused = this.precondition(workspaceId, path, request)
      if (refused) return refused
      const now = this.now()
      const record: UploadRecord = {
        upload: {
          id: this.id("up_"),
          workspaceId,
          createdByUserId: this.userId,
          idempotencyKey: key,
          byteLength: Number(request.byteLength),
          sha256: String(request.sha256),
          mediaType: String(request.mediaType),
          partSize: this.partSize,
          status: "open",
          objectId: null,
          expiresAt: now + 24 * 3600 * 1000,
          createdAt: now,
          updatedAt: now,
        },
        parts: new Map(),
        path,
        precondition: {
          mustNotExist: request.mustNotExist,
          baseVersionId: request.baseVersionId,
          force: request.force,
        },
        ...(request.source && typeof request.source === "object"
          ? { source: request.source as UploadRecord["source"] }
          : {}),
      }
      this.uploads.set(record.upload.id, record)
      return json(this.view(record), 201)
    }
    const record = this.uploads.get(parts[1])
    if (!record || record.upload.workspaceId !== workspaceId)
      return json({ error: "not found" }, 404)
    if (parts.length === 2 && method === "GET") return json(this.view(record))
    if (parts.length === 2 && method === "DELETE") {
      record.upload.status = "aborted"
      return json(null, 204)
    }
    if (parts[2] === "parts" && method === "PUT") {
      if (record.upload.status !== "open") return json({ error: "not found" }, 404)
      const partNumber = Number(parts[3])
      const bytes = await bodyBytes(init)
      const declared = (init.headers as Record<string, string>)["x-cognia-sha256"]
      if (declared !== digest(bytes)) return json({ error: "part digest mismatch" }, 422)
      const part: TeamFileUploadPart = {
        uploadId: record.upload.id,
        partNumber,
        byteLength: bytes.length,
        sha256: declared,
        createdAt: this.now(),
      }
      record.parts.set(partNumber, { part, bytes })
      return json(part)
    }
    if (parts[2] === "complete" && method === "POST") {
      if (record.committedVersionId) {
        const version = this.versions.get(record.committedVersionId)!
        return json({ entry: this.assemble(this.entries.get(version.entryId)!), version })
      }
      const override = await body()
      if (record.upload.status === "open") {
        const count = Math.ceil(record.upload.byteLength / record.upload.partSize)
        const chunks: Uint8Array[] = []
        for (let number = 1; number <= count; number++) {
          const held = record.parts.get(number)
          if (!held) return json({ error: `part ${number} is missing` }, 422)
          chunks.push(held.bytes)
        }
        const whole = concat(chunks)
        if (whole.length !== record.upload.byteLength || digest(whole) !== record.upload.sha256) {
          return json({ error: "the bytes do not match the declared SHA-256" }, 422)
        }
        record.upload.status = "completed"
        this.blobs.set(`upload:${record.upload.id}`, whole)
      }
      const path = override.path ? normalizeTeamPath(String(override.path)) : record.path
      const fields =
        override.mustNotExist || override.baseVersionId || override.force
          ? override
          : record.precondition
      const refused = this.precondition(workspaceId, path, fields)
      if (refused) return refused
      const committed = this.commit(
        workspaceId,
        path,
        this.blobs.get(`upload:${record.upload.id}`)!,
        record.upload.mediaType,
        token ? "token" : record.source?.method === "agent" ? "agent" : "person",
        token?.token.id
      )
      // The server keeps the source ids with the version.
      if (record.source?.hostId) committed.version.sourceHostId = record.source.hostId
      if (record.source?.sessionId) committed.version.sourceSessionId = record.source.sessionId
      if (record.source?.runId) committed.version.sourceRunId = record.source.runId
      record.committedVersionId = committed.version.id
      return json(committed)
    }
    return json({ error: "not found" }, 404)
  }

  private view(record: UploadRecord) {
    return {
      upload: record.upload,
      partCount: Math.ceil(record.upload.byteLength / record.upload.partSize),
      parts: [...record.parts.values()].map((held) => held.part),
      path: record.path,
      ...(record.committedVersionId ? { committedVersionId: record.committedVersionId } : {}),
    }
  }

  private async entryRoute(
    workspaceId: string,
    record: EntryRecord,
    rest: string[],
    method: string,
    url: URL,
    init: RequestInit,
    body: () => Promise<Record<string, unknown>>
  ): Promise<Response> {
    const entry = record.entry
    if (rest.length === 0 && method === "GET") {
      const blocked = this.isFolderRestrictedForCurrentUser(workspaceId, entry.path)
      return blocked ? this.restrictedError(blocked) : json(this.listed(record))
    }
    if (rest.length === 0 && method === "DELETE") {
      if (entry.trashedAt === null) {
        return conflict("not_trashed", this.assemble(record))
      }
      const baseRevisionParam = url.searchParams.get("baseRevision")
      if (baseRevisionParam !== null) {
        const baseRevision = Number(baseRevisionParam)
        if (!Number.isInteger(baseRevision) || baseRevision < 0) {
          return json({ error: "invalid baseRevision" }, 422)
        }
        if (entry.revision !== baseRevision) {
          return conflict("revision_mismatch", this.assemble(record))
        }
      }
      if (this.isPinned(entry.id)) return conflict("pinned", this.assemble(record))
      this.entries.delete(entry.id)
      this.nextSeq(workspaceId)
      return json(null, 204)
    }
    if (rest[0] === "versions" && rest[2] === "promote" && method === "POST") {
      const fields = await body()
      if (fields.force !== true && fields.baseVersionId !== entry.currentVersionId) {
        return conflict("version_mismatch", this.assemble(record))
      }
      const from = this.versions.get(rest[1]!)
      if (!from || from.entryId !== entry.id) return json({ error: "not found" }, 404)
      const committed = this.commit(
        workspaceId,
        entry.path,
        this.blobs.get(from.id)!,
        from.mediaType,
        "person"
      )
      committed.version.promotedFromVersionId = from.id
      return json(committed)
    }
    if (rest[0] === "versions" && rest.length === 1) {
      const versions = [...this.versions.values()]
        .filter((v) => v.entryId === entry.id)
        .sort((a, b) => b.entryRevision - a.entryRevision)
        .map((v) => ({
          ...v,
          current: v.id === entry.currentVersionId,
          pins: this.livePins(v.id),
        }))
      return json({ versions })
    }
    if (rest[0] === "content" && method === "GET") {
      const versionId = url.searchParams.get("version") ?? entry.currentVersionId
      const version = this.versions.get(versionId)
      if (!version || version.entryId !== entry.id) return json({ error: "not found" }, 404)
      const bytes = this.blobs.get(version.id)!
      const range = ((init.headers ?? {}) as Record<string, string>).range
      const headers = {
        "content-type": version.mediaType,
        "x-cognia-sha256": version.sha256,
        "x-cognia-byte-length": String(version.byteLength),
        "x-cognia-version-id": version.id,
        "accept-ranges": "bytes",
      }
      const start = range ? Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? 0) : 0
      if (range && start >= bytes.length) {
        return new Response(null, {
          status: 416,
          headers: { "content-range": `bytes */${bytes.length}` },
        })
      }
      const slice = bytes.slice(start)
      return new Response(slice as unknown as BodyInit, {
        status: range ? 206 : 200,
        headers: {
          ...headers,
          "content-length": String(slice.length),
          ...(range
            ? { "content-range": `bytes ${start}-${bytes.length - 1}/${bytes.length}` }
            : {}),
        },
      })
    }
    const revisionBase = (fields: Record<string, unknown>): Response | null => {
      if (fields.force === true) return null
      if (typeof fields.baseRevision !== "number") {
        return json({ error: "state the base: baseRevision or force" }, 422)
      }
      return fields.baseRevision === entry.revision
        ? null
        : conflict("revision_mismatch", this.assemble(record))
    }
    if (rest[0] === "move" && method === "POST") {
      const fields = await body()
      const refused = revisionBase(fields)
      if (refused) return refused
      const target = normalizeTeamPath(String(fields.path))
      const occupant = this.live(workspaceId, target)
      if (occupant && occupant.id !== entry.id) return conflict("exists", occupant)
      entry.path = target
      entry.name = teamPathName(target)
      entry.revision += 1
      record.changeSeq = this.nextSeq(workspaceId)
      return json(this.assemble(record))
    }
    if (rest[0] === "trash" && method === "POST") {
      const refused = revisionBase(await body())
      if (refused) return refused
      entry.trashedAt = this.now()
      entry.trashedByUserId = this.userId
      entry.revision += 1
      record.changeSeq = this.nextSeq(workspaceId)
      return json(this.assemble(record))
    }
    if (rest[0] === "restore" && method === "POST") {
      const fields = await body()
      if (typeof fields.baseRevision === "number" && fields.baseRevision !== entry.revision) {
        return conflict("revision_mismatch", this.assemble(record))
      }
      // A file that is not in the Trash is answered as it is.
      if (entry.trashedAt === null) return json(this.assemble(record))
      const target = fields.path ? normalizeTeamPath(String(fields.path)) : entry.path
      const occupant = this.live(workspaceId, target)
      if (occupant) return conflict("path_occupied", occupant)
      entry.path = target
      entry.name = teamPathName(target)
      entry.trashedAt = null
      entry.trashedByUserId = null
      delete record.trashBatchId
      entry.revision += 1
      record.changeSeq = this.nextSeq(workspaceId)
      return json(this.assemble(record))
    }
    return json({ error: "not found" }, 404)
  }
}
