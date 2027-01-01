// Owner-side share service: create / revoke / inspect public links.
//
// Every request goes through `proxyFetch`: the worker URL is whatever the user
// typed in Settings, so it is never on the packaged shell's `connect-src`
// allowlist, and a renderer `fetch` would also ignore the configured proxy.
//
import {
  runPersonalEgressOperation,
  type PersonalEgressContext,
} from "@/lib/execution/personal-egress"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { checkSnapshotFileShare, loadEffectiveFileSharingPolicy } from "@/lib/filespace/policy"
import { abortError, withHttpRetry, throwIfAborted } from "@/lib/network/http-retry"

import { generateShareKey, encodeShareKey } from "./keys"
import { bytesToHex } from "@noble/hashes/utils.js"
import { verifyShareDeployment, ShareDeploymentError } from "./capabilities"
import { SHARE_BLOB_CHUNK_BYTES, shareBlobStoredBytes } from "./blob-crypto"
import { encryptSharePayloadWithMaterial, prepareShareKeyMaterial, randomBytes } from "./crypto"
import { resolveShareEndpoint, type ShareEndpoint } from "./config"
import {
  prepareShareFileEntry,
  readShareResponseError,
  uploadShareBlob,
  type ShareBlobSource,
} from "./blobs"
import { assertPersonalShareSnapshot } from "./personal-snapshot"
import { checkShareSelectionLimits, type ShareSelectionLimitViolation } from "./file-selection"
import {
  deleteSharedLink,
  editSharedLink,
  hasPersistentShareStorage,
  recordSharedLink,
  markSharedLinkRevoked,
  recordDirectRevoke,
  SharedLinkChangedError,
  getSharedLinkByCode,
  type SharedLinkRow,
} from "@/lib/db/shared-links"
import {
  captureDatabaseScope,
  DatabaseScopeChangedError,
  type DatabaseScopeSnapshot,
} from "@/lib/db/schema"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import type { CreateShareRequest, ShareFileEntry, SharePayload, ShareStats } from "./types"
import type {
  CreateShareFile,
  CreateShareInput,
  CreatedShare,
} from "@cognia/plugin-contract/lib/share/client"
export type {
  CreateShareFile,
  CreateShareInput,
  CreateShareProgress,
  CreatedShare,
} from "@cognia/plugin-contract/lib/share/client"

/** Raised when the upload bearer secret hasn't been configured yet. */
export class ShareNotConfiguredError extends Error {
  constructor() {
    super("Share service is not configured: set the worker URL and upload secret in Settings")
    this.name = "ShareNotConfiguredError"
  }
}

/** Raised for a non-2xx response from the worker. */
export class ShareRequestError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = "ShareRequestError"
  }
}

/** The share worker's default maximum JSON request size. */
export const DEFAULT_SHARE_MAX_BODY_BYTES = 10 * 1024 * 1024

/** Raised before upload when the encrypted request cannot fit on the worker. */
export class SharePayloadTooLargeError extends Error {
  constructor(
    readonly actualBytes: number,
    readonly maxBytes: number
  ) {
    super(`Encrypted share request is ${actualBytes} bytes; maximum is ${maxBytes} bytes`)
    this.name = "SharePayloadTooLargeError"
  }
}

export function assertShareRequestSize(
  serializedBody: string,
  maxBytes = DEFAULT_SHARE_MAX_BODY_BYTES
): void {
  let actualBytes = 0
  for (const character of serializedBody) {
    const codePoint = character.codePointAt(0) ?? 0
    actualBytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
  }
  if (actualBytes > maxBytes) {
    throw new SharePayloadTooLargeError(actualBytes, maxBytes)
  }
}

/** Raised before anything is uploaded when the files exceed the server's limits. */
export class ShareFilesTooLargeError extends Error {
  constructor(readonly violations: ShareSelectionLimitViolation[]) {
    super("The selected files exceed what one share can carry")
    this.name = "ShareFilesTooLargeError"
  }
}

/**
 * Uploading a share's files failed after the share was created. `revoked`
 * says whether the half-made share was withdrawn; when it was not, the link
 * stays in My Shares so the owner can revoke it.
 */
export class ShareFilesUploadError extends Error {
  constructor(
    readonly revoked: boolean,
    readonly cause: unknown,
    readonly code: string
  ) {
    super(
      revoked
        ? "Uploading the share's files failed; the link was withdrawn"
        : "Share withdrawal could not be confirmed. Retry withdrawal in My shares."
    )
    this.name = "ShareFilesUploadError"
  }
}

/**
 * Recording a newly published share link locally failed after the remote share
 * was created. `revoked` says whether the remote link was withdrawn to avoid
 * leaving an unmanageable orphan live on the server.
 */
export class ShareLocalRecordError extends Error {
  constructor(
    readonly revoked: boolean,
    readonly code: string,
    readonly cause: unknown
  ) {
    super(
      revoked
        ? "Saving the share link locally failed; the link was withdrawn"
        : "Share publication and withdrawal could not be confirmed. Retry withdrawal in My shares."
    )
    this.name = "ShareLocalRecordError"
  }
}

/**
 * What an entry point hands the share dialog: the payload, and any files it
 * produced itself (media a transcript could not inline).
 */
export interface ShareBuild {
  payload: SharePayload
  attachments: CreateShareFile[]
  /** Optional source conversation id for single-conversation shares without a FileSpace source (e.g. quote cards). */
  sessionId?: string
  /** Number of private media files embedded inline in the payload (still subject to file-sharing policy). */
  inlinedMediaCount?: number
  /** Media references whose bytes were gone, named in the payload without a link. */
  unavailableMedia?: number
  /**
   * Optional authorization check re-run when publishing a previously previewed
   * build without rebuilding its content.
   */
  revalidate?: () => Promise<void>
}

/**
 * Headers for owner-only actions (stats / delete). Sends the per-share
 * `X-Owner-Token` when we have one (new shares), otherwise the upload-secret
 * bearer for legacy shares. Requires at least one credential.
 */
function ownerActionHeaders(endpoint: ShareEndpoint, ownerToken?: string): HeadersInit {
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (ownerToken) headers["X-Owner-Token"] = ownerToken
  else if (endpoint.uploadSecret) headers["Authorization"] = `Bearer ${endpoint.uploadSecret}`
  if (!ownerToken && !endpoint.uploadSecret) throw new ShareNotConfiguredError()
  return headers
}

/** Resolve an existing link's service, preserving ownership after settings change. */
export async function resolveShareOwnerRequest(
  code: string,
  endpoint?: ShareEndpoint,
  preloadedRow?: SharedLinkRow | null
): Promise<{ baseUrl: string; headers: HeadersInit; row?: SharedLinkRow }> {
  const [configured, row] = await Promise.all([
    endpoint ? Promise.resolve(endpoint) : resolveShareEndpoint(),
    preloadedRow === undefined
      ? getSharedLinkByCode(code)
      : Promise.resolve(preloadedRow ?? undefined),
  ])
  let baseUrl = configured.baseUrl.replace(/\/+$/, "")
  let uploadSecret = configured.uploadSecret
  if (row) {
    let original: URL
    try {
      original = new URL(row.url)
    } catch {
      throw new ShareRequestError(400, "Invalid stored share URL")
    }
    // Both the current viewer and pre-Phase-4 links identify the original
    // service, including a reverse-proxy path prefix. Never forward fragments.
    const suffix = original.pathname.endsWith("/share/view")
      ? "/share/view"
      : `/v/${encodeURIComponent(code)}`
    if (
      !["http:", "https:"].includes(original.protocol) ||
      original.username ||
      original.password ||
      !original.pathname.endsWith(suffix)
    ) {
      throw new ShareRequestError(400, "Invalid stored share URL")
    }
    const originalBase = original.origin + original.pathname.slice(0, -suffix.length)
    if (row.ownerToken || new URL(baseUrl).href !== new URL(originalBase).href) uploadSecret = ""
    baseUrl = originalBase
  }
  return { baseUrl, headers: ownerActionHeaders({ baseUrl, uploadSecret }, row?.ownerToken), row }
}

async function hashShareFiles(
  files: CreateShareFile[],
  sources: ShareBlobSource[],
  input: CreateShareInput
): Promise<ShareFileEntry[]> {
  const total = sources.reduce((sum, source) => sum + source.size, 0)
  const entries: ShareFileEntry[] = []
  let before = 0
  for (const [index, file] of files.entries()) {
    entries.push(
      await prepareShareFileEntry(file, sources[index], {
        signal: input.signal,
        onProgress: (done) =>
          input.onProgress?.({
            phase: "hashing",
            fileIndex: index,
            fileCount: files.length,
            path: file.path,
            done: before + done,
            total,
          }),
      })
    )
    before += sources[index].size
  }
  return entries
}

function newShareCode(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
  let code = ""
  while (code.length < 12) {
    for (const byte of randomBytes(16)) {
      if (byte >= 248) continue
      code += alphabet[byte % alphabet.length]
      if (code.length === 12) break
    }
  }
  return code
}

export class ShareOwnerSyncError extends Error {
  constructor(
    readonly remote: "revoked" | "renewed",
    readonly cause: unknown,
    readonly expiresAt?: number
  ) {
    super("Remote share " + remote + " but the local receipt could not be saved")
    this.name = "ShareOwnerSyncError"
  }
}

async function readPublishReceipt(response: Response, code: string, draft: boolean) {
  if (!response.ok)
    throw new ShareRequestError(response.status, await readShareResponseError(response))
  const body = await response.json()
  if (
    body?.code !== code ||
    !Number.isSafeInteger(body.expiresAt) ||
    body.expiresAt <= 0 ||
    (draft ? body.draft !== true : body.draft === true)
  ) {
    throw new ShareRequestError(502, "Invalid share publication receipt")
  }
  return body.expiresAt as number
}

async function withdrawShare(
  baseUrl: string,
  row: SharedLinkRow,
  scope: DatabaseScopeSnapshot,
  request: typeof proxyFetch
): Promise<boolean> {
  if (scope.isActive()) {
    await editSharedLink(row.code, row.id, scope, (current) => {
      current.revokePending = true
    }).catch(() => undefined)
  }
  const response = await request(baseUrl + "/v1/share/" + row.code, {
    method: "DELETE",
    redirect: "error",
    headers: { "X-Owner-Token": row.ownerToken! },
  }).catch(() => null)
  if (response?.status !== 204) return false
  if (scope.isActive()) await deleteSharedLink(row.code, scope, row.id).catch(() => undefined)
  return true
}

let pendingCreateScope: DatabaseScopeSnapshot | null = null

export function runWithPinnedShareScope<T>(scope: DatabaseScopeSnapshot, fn: () => T): T {
  const previous = pendingCreateScope
  pendingCreateScope = scope
  try {
    return fn()
  } finally {
    pendingCreateScope = previous
  }
}

export async function createShareLink(
  input: CreateShareInput,
  endpoint?: ShareEndpoint,
  credentialContext?: PersonalEgressContext,
  scope?: DatabaseScopeSnapshot
): Promise<CreatedShare> {
  const dbScope = scope ?? pendingCreateScope ?? captureDatabaseScope()
  dbScope.assertActive()
  if (
    (input.maxViews !== undefined &&
      (!Number.isInteger(input.maxViews) || input.maxViews < 1 || input.maxViews > 2147483647)) ||
    (input.burnAfterRead !== undefined && typeof input.burnAfterRead !== "boolean")
  )
    throw new RangeError("Invalid share view limit")
  await assertPersonalShareSnapshot(input.payload)
  const ep = endpoint ?? (await resolveShareEndpoint())
  if (!ep.organization && !ep.uploadSecret) throw new ShareNotConfiguredError()
  if (!hasPersistentShareStorage()) throw new ShareDeploymentError("storage")
  const files = input.files?.slice() ?? []
  const request: typeof proxyFetch = (url, init) =>
    runPersonalEgressOperation(credentialContext ?? {}, () => proxyFetch(url, init))
  if (
    input.ownerScope?.startsWith("plugin:") &&
    (files.length || input.hasFiles || input.payload.kind === "file-bundle")
  ) {
    const { policy } = await loadEffectiveFileSharingPolicy({ refreshOrg: true })
    dbScope.assertActive()
    const denial = checkSnapshotFileShare(policy, input.ttlSeconds)
    if (denial) throw new Error(denial)
  }
  const sources = await Promise.all(files.map((file) => file.open()))
  const sizes = files.map((file, index) => ({ path: file.path, size: sources[index].size }))
  const violations = checkShareSelectionLimits(sizes)
  if (violations.length) throw new ShareFilesTooLargeError(violations)
  const key = generateShareKey()
  const material = await prepareShareKeyMaterial(key, input.passphrase)
  dbScope.assertActive()
  await assertPersonalShareSnapshot(input.payload)
  const organization = files.length ? ep.organization : undefined
  const service = await verifyShareDeployment(
    ep.baseUrl,
    request,
    input.signal,
    organization
      ? (_, init) =>
          runPersonalEgressOperation(credentialContext ?? {}, () =>
            organization.request("/v1/share-capabilities", init ?? {})
          )
      : request
  )
  if (
    input.ttlSeconds !== undefined &&
    (!Number.isSafeInteger(input.ttlSeconds) ||
      input.ttlSeconds < 1 ||
      input.ttlSeconds > service.maxTtlSeconds)
  )
    throw new ShareDeploymentError("ttl", service.maxTtlSeconds)
  if (ep.organization && !service.organizations) throw new ShareDeploymentError("organization")
  if (files.length && (!service.files || service.blobChunkBytes !== SHARE_BLOB_CHUNK_BYTES))
    throw new ShareDeploymentError("files")
  const actualLimits = checkShareSelectionLimits(sizes, service)
  if (actualLimits.length) throw new ShareFilesTooLargeError(actualLimits)
  dbScope.assertActive()
  const entries = await hashShareFiles(files, sources, input)
  const payload = entries.length > 0 ? { ...input.payload, files: entries } : input.payload
  const envelope = await encryptSharePayloadWithMaterial(payload, material)
  const body: CreateShareRequest = {
    envelope,
    passphrase: Boolean(envelope.pp),
    ttlSeconds: input.ttlSeconds,
    maxViews: input.burnAfterRead ? 1 : input.maxViews,
    burnAfterRead: input.burnAfterRead,
    blobIds: entries.filter((entry) => entry.chunkCount > 0).map((entry) => entry.blobId),
    blobBytes: entries.reduce((total, entry) => total + shareBlobStoredBytes(entry.size), 0),
  }
  const serializedBody = JSON.stringify(body)
  assertShareRequestSize(serializedBody, service.maxBodyBytes)
  await assertPersonalShareSnapshot(input.payload)
  dbScope.assertActive()
  throwIfAborted(input.signal)

  const code = newShareCode()
  const ownerToken = bytesToHex(randomBytes(32))
  const publicUrl = ep.baseUrl + "/share/view?c=" + code
  const url = publicUrl + "#k=" + encodeShareKey(key)
  const path = "/v1/share/" + code
  let row: SharedLinkRow
  try {
    row = await recordSharedLink(
      {
        code,
        url,
        ownerToken,
        publication: "draft",
        orgId: ep.organization?.orgId,
        kind: payload.kind,
        title: payload.title,
        createdAt: Date.now(),
        maxViews: body.maxViews,
        burnAfterRead: Boolean(body.burnAfterRead),
        hasPassphrase: Boolean(input.passphrase),
        ownerScope: input.ownerScope,
        files: entries.map((entry) => ({
          path: entry.path,
          size: entry.size,
          sha256: entry.sha256,
        })),
        hasFiles: input.hasFiles || entries.length > 0 || payload.kind === "file-bundle",
        sessionId: input.sessionId,
        sessionIds: input.sessionIds,
      },
      dbScope
    )
  } catch (error) {
    if (error instanceof DatabaseScopeChangedError) throw error
    throw new ShareDeploymentError("storage")
  }

  let activated = false
  let draftAttempts = 0
  let step: "draft" | "upload" | "publish" | "record" = "draft"
  let expiresAt: number
  try {
    const init: RequestInit = {
      method: "PUT",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "X-Owner-Token": ownerToken,
        ...(!ep.organization ? { Authorization: "Bearer " + ep.uploadSecret } : {}),
      },
      body: serializedBody,
      signal: input.signal,
    }
    const created = await withHttpRetry(
      () => {
        dbScope.assertActive()
        if (!hasPersistentShareStorage()) throw new ShareDeploymentError("storage")
        draftAttempts++
        return ep.organization
          ? runPersonalEgressOperation(credentialContext ?? {}, () =>
              ep.organization!.request(path + "/draft", init)
            )
          : request(ep.baseUrl + path + "/draft", init)
      },
      { signal: input.signal, maxAttempts: 2 }
    )
    await readPublishReceipt(created, code, true)
    step = "upload"
    const total = entries.reduce((sum, entry) => sum + entry.size, 0)
    let before = 0
    for (const [index, entry] of entries.entries()) {
      dbScope.assertActive()
      await uploadShareBlob({
        baseUrl: ep.baseUrl,
        code,
        ownerToken,
        material: material.bytes,
        entry,
        source: await files[index].open(),
        fetchImpl: request,
        signal: input.signal,
        onProgress: (done) =>
          input.onProgress?.({
            phase: "uploading",
            fileIndex: index,
            fileCount: entries.length,
            path: entry.path,
            done: before + done,
            total,
          }),
      })
      before += entry.size
    }
    throwIfAborted(input.signal)
    await assertPersonalShareSnapshot(input.payload)
    step = "record"
    await editSharedLink(code, row.id, dbScope, (current) => {
      if (current.revokePending) throw abortError()
      current.publication = "publishing"
    })
    step = "publish"
    const published = await withHttpRetry(
      () => {
        dbScope.assertActive()
        return request(ep.baseUrl + path + "/publish", {
          method: "POST",
          headers: { "X-Owner-Token": ownerToken },
          signal: input.signal,
          redirect: "error",
        })
      },
      { signal: input.signal, maxAttempts: 2 }
    )
    expiresAt = await readPublishReceipt(published, code, false)
    throwIfAborted(input.signal)
    step = "record"
    await editSharedLink(code, row.id, dbScope, (current) => {
      if (current.revokePending) throw abortError()
      activated = current.publication === "publishing"
      current.expiresAt = expiresAt
      delete current.publication
    })
  } catch (error) {
    if (
      step === "draft" &&
      draftAttempts === 1 &&
      error instanceof ShareRequestError &&
      error.status >= 400 &&
      error.status < 500
    ) {
      if (dbScope.isActive()) await deleteSharedLink(code, dbScope, row.id)
      throw error
    }
    const revoked = await withdrawShare(ep.baseUrl, row, dbScope, request)
    if (error instanceof DatabaseScopeChangedError) throw error
    if (input.signal?.aborted && revoked) throw abortError()
    if (step === "record" || !dbScope.isActive())
      throw new ShareLocalRecordError(revoked, code, error)
    if (step === "upload" || !revoked) throw new ShareFilesUploadError(revoked, error, code)
    throw error
  }

  if (activated && dbScope.isActive()) {
    void getPluginEventHooks().dispatchShareLinkCreate({
      code,
      kind: payload.kind,
      title: payload.title,
      url: publicUrl,
      expiresAt,
    })
  }
  return { code, url, expiresAt }
}

export async function revokeShareLink(
  code: string,
  endpoint?: ShareEndpoint,
  credentialContext?: PersonalEgressContext,
  options?: { retry?: boolean; rowId?: string }
): Promise<void> {
  const dbScope = captureDatabaseScope()
  const { baseUrl, headers, row } = await resolveShareOwnerRequest(code, endpoint)
  dbScope.assertActive()
  if (options?.rowId && row?.id !== options.rowId) throw new SharedLinkChangedError()
  if (row?.revoked) return
  if (row && !row.revokePending) {
    await editSharedLink(code, row.id, dbScope, (current) => {
      current.revokePending = true
    })
  }
  const send = () => {
    dbScope.assertActive()
    return runPersonalEgressOperation(credentialContext ?? {}, () =>
      proxyFetch(baseUrl + "/v1/share/" + encodeURIComponent(code), {
        method: "DELETE",
        headers,
        redirect: "error",
      })
    )
  }
  const res = options?.retry ? await withHttpRetry(send, { maxAttempts: 3 }) : await send()
  if (res.status !== 204) throw new ShareRequestError(res.status, await readShareResponseError(res))
  if (!dbScope.isActive()) return
  try {
    const result = row
      ? await markSharedLinkRevoked(code, dbScope, row.id)
      : await recordDirectRevoke(dbScope, baseUrl, code)
    if (result === "revoked" && !row?.publication && dbScope.isActive()) {
      void getPluginEventHooks().dispatchShareLinkRevoke(code)
    }
  } catch (error) {
    throw new ShareOwnerSyncError("revoked", error)
  }
}

export async function getShareStats(
  code: string,
  endpoint?: ShareEndpoint,
  credentialContext?: PersonalEgressContext,
  rowId?: string
): Promise<ShareStats | null> {
  const dbScope = captureDatabaseScope()
  const { baseUrl, headers, row } = await resolveShareOwnerRequest(code, endpoint)
  dbScope.assertActive()
  if (rowId && row?.id !== rowId) throw new SharedLinkChangedError()
  const res = await runPersonalEgressOperation(credentialContext ?? {}, () =>
    proxyFetch(baseUrl + "/v1/share/" + encodeURIComponent(code) + "/stats?lifecycle=1", {
      method: "GET",
      headers,
      cache: "no-store",
      redirect: "error",
    })
  )
  let stats: ShareStats | null
  if (!res.ok) {
    if (res.status !== 404)
      throw new ShareRequestError(res.status, await readShareResponseError(res))
    const receipt = await res.json().catch(() => null)
    if (receipt?.error !== "not found") throw new ShareRequestError(res.status, res.statusText)
    stats = null
  } else {
    stats = (await res.json()) as ShareStats
    if (
      !Number.isSafeInteger(stats?.viewCount) ||
      stats.viewCount < 0 ||
      (stats.revoked !== undefined && typeof stats.revoked !== "boolean") ||
      (stats.expiresAt !== undefined &&
        (!Number.isSafeInteger(stats.expiresAt) || stats.expiresAt <= 0)) ||
      (stats.state !== undefined && !["draft", "active", "exhausted"].includes(stats.state))
    )
      throw new ShareRequestError(502, "Invalid owner statistics")
  }
  if (row && !row.revoked && dbScope.isActive()) {
    let activated = false
    let renewed: number | undefined
    const current = await editSharedLink(code, row.id, dbScope, (link) => {
      if (stats?.expiresAt !== undefined) {
        if (link.renewal && link.renewal.expiresAt <= stats.expiresAt) {
          if (stats.expiresAt > (link.expiresAt ?? 0)) renewed = stats.expiresAt
          delete link.renewal
        }
        link.expiresAt = Math.max(link.expiresAt ?? 0, stats.expiresAt)
      }
      if (!stats || stats.revoked) link.remoteState = "unavailable"
      else {
        link.viewCount = Math.max(stats.viewCount, link.viewCount ?? 0)
        if (
          stats.state === "exhausted" ||
          (link.maxViews !== undefined && link.viewCount >= link.maxViews)
        )
          link.remoteState = "exhausted"
        else if (stats.state === "active" && link.remoteState !== "exhausted") {
          if (link.publication === "publishing" && !link.revokePending) {
            delete link.publication
            activated = true
          }
          delete link.remoteState
        }
      }
    })
    if (renewed !== undefined && dbScope.isActive())
      void getPluginEventHooks().dispatchShareLinkRenew(code, renewed)
    if (activated && dbScope.isActive()) {
      void getPluginEventHooks().dispatchShareLinkCreate({
        code,
        kind: current.kind,
        title: current.title,
        url: current.url.split("#")[0],
        expiresAt: current.expiresAt,
      })
    }
  }
  return stats
}
