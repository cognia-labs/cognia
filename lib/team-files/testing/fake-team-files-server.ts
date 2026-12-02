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

import { CollabClient } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

import type {
  TeamFileEntry,
  TeamFileListItem,
  TeamFilePin,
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
  readonly versions = new Map<string, TeamFileVersion>()
  readonly blobs = new Map<string, Uint8Array>()
  readonly tokens = new Map<string, TokenRecord>()
  /** `versionId|holderKind|holderId` → pin; a lapsed lease no longer counts. */
  readonly pins = new Map<string, TeamFilePin>()
  /** Every request, in order: `METHOD path`. */
  readonly requests: string[] = []
  private readonly now: () => number
  private sequence = 0
  private readonly workspaceSeq = new Map<string, number>()
  private failures: { status: number; match?: RegExp }[] = []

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
  failNext(count: number, status: number, match?: RegExp): void {
    for (let index = 0; index < count; index++) this.failures.push({ status, match })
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
    return this.fetch(url, init)
  }

  /**
   * A signed-in person's collaboration context over {@link collabFetch}, as
   * `resolveCurrentCollabContext` answers it (hook and component tests).
   */
  collabContext(accessToken = "logto-at"): CurrentCollabContext {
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

  private commit(
    workspaceId: string,
    path: string,
    bytes: Uint8Array,
    mediaType: string,
    method: TeamFileVersion["uploadMethod"],
    tokenId?: string
  ): { entry: TeamFileEntry; version: TeamFileVersion } {
    const now = this.now()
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
      const [{ status }] = this.failures.splice(failure, 1)
      return json({ error: "injected" }, status)
    }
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
    const match = url.pathname.match(
      new RegExp(`^/v1/orgs/${this.orgId}/workspaces/([^/]+)/team-files(/.*)?$`)
    )
    if (!match) return json({ error: "not found" }, 404)
    const workspaceId = decodeURIComponent(match[1])
    if (!this.workspaces.some((w) => w.id === workspaceId)) return json({ error: "not found" }, 404)
    if (token && token.token.workspaceId !== workspaceId)
      return json({ error: "unauthorized" }, 401)
    const rest = match[2] ?? ""
    // A pin changes no bytes: reading is enough (ADR-0262 S6).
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
    if (rest === "/lookup" && method === "GET") {
      const entry = this.live(workspaceId, normalizeTeamPath(url.searchParams.get("path") ?? ""))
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
      // Canonicalize nested folder spelling from staying entries first (A20).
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
    if (rest === "/trash" && method === "DELETE") {
      let purged = 0
      let skippedPinned = 0
      const seq = this.nextSeq(workspaceId)
      for (const [id, record] of [...this.entries.entries()]) {
        if (record.entry.workspaceId !== workspaceId || record.entry.trashedAt === null) continue
        const pinned = [...this.versions.values()].some(
          (version) => version.entryId === id && this.livePins(version.id).length > 0
        )
        if (pinned) {
          skippedPinned += 1
        } else {
          this.entries.delete(id)
          purged += 1
        }
      }
      if (purged === 0) {
        // Keep sequence untouched if nothing actually changed.
        this.workspaceSeq.set(workspaceId, Math.max(0, seq - 1))
      }
      return json({ purged, skippedPinned })
    }
    if (rest === "/trash" && method === "GET") {
      const trashed = [...this.entries.values()]
        .filter((r) => r.entry.workspaceId === workspaceId && r.entry.trashedAt !== null)
        .map((r) => this.assemble(r))
        .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0))
      const offset = Number(url.searchParams.get("cursor") ?? 0)
      const limit = Number(url.searchParams.get("limit") ?? 100)
      const next = offset + limit < trashed.length ? String(offset + limit) : undefined
      return json({
        items: trashed.slice(offset, offset + limit),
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

  private list(workspaceId: string, params: URLSearchParams): Response {
    const snapshotSeq = this.currentSeq(workspaceId)
    const rawCursor = params.get("cursor")
    const sinceSeqParam = params.get("sinceSeq")
    if (!rawCursor && sinceSeqParam !== null && Number(sinceSeqParam) === snapshotSeq) {
      return json({ items: [], snapshotSeq, unchanged: true })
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
        items.set(key, { item: { kind: "file", ...this.assemble(record) }, seq: record.changeSeq })
      } else {
        const name = below.slice(0, below.indexOf("/"))
        const folderPath = prefix ? `${prefix}/${name}` : name
        const folderKey = teamPathKey(folderPath)
        const existing = items.get(folderKey)
        const maxSeq = Math.max(existing?.seq ?? 0, record.changeSeq)
        items.set(folderKey, {
          item: existing?.item ?? { kind: "folder", name, path: folderPath },
          seq: maxSeq,
        })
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
      ...(after.length > limit
        ? { nextCursor: `v1:${cursorSeq}:${page[page.length - 1]![0]}` }
        : {}),
      ...(changedBeforeCursor.length > 0 ? { changedBeforeCursor } : {}),
    })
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
    if (rest.length === 0 && method === "GET") return json(this.assemble(record))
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
      const pinned = [...this.versions.values()].some(
        (version) => version.entryId === entry.id && this.livePins(version.id).length > 0
      )
      if (pinned) return conflict("pinned", this.assemble(record))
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
      const target = fields.path ? normalizeTeamPath(String(fields.path)) : entry.path
      const occupant = this.live(workspaceId, target)
      if (occupant) return conflict("path_occupied", occupant)
      entry.path = target
      entry.name = teamPathName(target)
      entry.trashedAt = null
      entry.trashedByUserId = null
      entry.revision += 1
      record.changeSeq = this.nextSeq(workspaceId)
      return json(this.assemble(record))
    }
    return json({ error: "not found" }, 404)
  }
}
