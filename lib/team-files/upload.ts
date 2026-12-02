/**
 * Uploading one file to team files (ADR-0262 §5), resumably.
 *
 * The shape follows the session attachment uploader
 * (`lib/companion/attachment-upload-client.ts`): hash first, then let the
 * server's answer decide the rest. The server reserves the upload under an
 * idempotency key, fixes the part size, and lists the parts it already holds,
 * so a second run of the same upload sends only what is missing. The key is
 * derived from everything the reservation and the commit depend on
 * (workspace, path, digest, length, media type, base), so it is the same on
 * every retry of one upload and different for any other.
 *
 * A reused key always answers with its old upload, even one that expired, was
 * aborted, or already committed (to an entry that may since have been
 * trashed). Such an answer moves to the next attempt number, so every run
 * walks to the first upload it can still finish.
 *
 * Parts go up with a few in flight, each with its own SHA-256; transient
 * failures are retried (`lib/network/http-retry.ts`). The server checks the
 * whole file's digest when the upload completes, which is also what catches
 * a file that changed after it was hashed.
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"

import { abortError, throwIfAborted } from "@/lib/network/http-retry"

import type {
  TeamFileCommitted,
  TeamFilePrecondition,
  TeamFileUploadSource,
  TeamFileUploadView,
} from "@/types/team-files"

import { TeamFilesClient, retryingTransport } from "./client"

/** Bytes read at a time while hashing. */
export const TEAM_FILES_HASH_CHUNK_BYTES = 16 * 1024 * 1024
/** Parts in flight at once. */
export const TEAM_FILES_UPLOAD_CONCURRENCY = 3
/** Attempt numbers tried before giving up on finding a usable upload. */
export const TEAM_FILES_UPLOAD_MAX_KEY_ATTEMPTS = 8

/** Where the bytes come from: a browser `Blob`, a file on disk. */
export interface TeamFileByteSource {
  readonly size: number
  /** Exactly `length` bytes from `offset`; fewer means the source changed. */
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>
}

/** The source got shorter (or was replaced) while it was being read. */
export class TeamFileSourceChangedError extends Error {
  constructor() {
    super("the file changed while it was being read")
    this.name = "TeamFileSourceChangedError"
  }
}

/** A `Blob` (or `File`) as a byte source. */
export function blobByteSource(blob: Blob): TeamFileByteSource {
  return {
    size: blob.size,
    read: async (offset, length) =>
      new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()),
  }
}

/** Lowercase hex SHA-256 of a whole source, read a chunk at a time. */
export async function hashTeamFileSource(
  source: TeamFileByteSource,
  options: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {}
): Promise<string> {
  const hasher = sha256.create()
  for (let offset = 0; offset < source.size; offset += TEAM_FILES_HASH_CHUNK_BYTES) {
    throwIfAborted(options.signal)
    const length = Math.min(TEAM_FILES_HASH_CHUNK_BYTES, source.size - offset)
    const bytes = await source.read(offset, length, options.signal)
    if (bytes.length !== length) throw new TeamFileSourceChangedError()
    hasher.update(bytes)
    options.onProgress?.(offset + length, source.size)
  }
  options.onProgress?.(source.size, source.size)
  return bytesToHex(hasher.digest())
}

function preconditionTag(precondition: TeamFilePrecondition): string {
  switch (precondition.kind) {
    case "mustNotExist":
      return "new"
    case "baseVersion":
      return `base:${precondition.versionId}`
    case "force":
      return "force"
  }
}

/**
 * The idempotency key of one upload: the same for every retry of it, and
 * different for any other target, content or base. `attempt` moves past
 * uploads the server can no longer finish.
 */
export function teamFileUploadKey(input: {
  orgId: string
  workspaceId: string
  path: string
  sha256: string
  byteLength: number
  mediaType: string
  precondition: TeamFilePrecondition
  attempt?: number
}): string {
  const canonical = JSON.stringify([
    "cognia-team-file-upload",
    input.orgId,
    input.workspaceId,
    input.path,
    input.sha256,
    input.byteLength,
    input.mediaType,
    preconditionTag(input.precondition),
  ])
  const digest = bytesToHex(sha256(new TextEncoder().encode(canonical)))
  return `tfu-${digest}${input.attempt ? `-${input.attempt}` : ""}`
}

/** Whether a reserved upload can still be finished by this run. */
function usable(view: TeamFileUploadView): boolean {
  const { status } = view.upload
  if (status === "open" || status === "completing") return true
  // Completed but never committed (a commit that failed): committing again
  // needs no bytes. Completed and committed: it already made its version.
  return status === "completed" && !view.committedVersionId
}

export type TeamFileUploadProgress =
  | { phase: "hashing"; done: number; total: number }
  | { phase: "sending"; done: number; total: number; uploadId: string }
  | { phase: "committing"; done: number; total: number; uploadId: string }

export interface UploadTeamFileInput {
  client: TeamFilesClient
  workspaceId: string
  /** The normalized target path. */
  path: string
  source: TeamFileByteSource
  mediaType: string
  precondition: TeamFilePrecondition
  /** The source's digest, when the caller already has it; skips hashing. */
  sha256?: string
  /**
   * An earlier attempt's upload id for this same task (A06): checked first so
   * a retry after a lost completion receipt recovers the committed version
   * instead of creating a new version over someone else's update.
   */
  existingUploadId?: string
  /**
   * When true, if the server answers an idempotent reserve with an already-
   * committed upload, recover that committed version instead of bumping the
   * attempt number (A06).
   */
  reuseCommitted?: boolean
  /**
   * When true, cancelling via `signal` issues a best-effort `abortUpload` so
   * server quota and open-upload slots are released promptly (A09).
   */
  abortOnCancel?: boolean
  /** Where the upload came from (an agent tool, a run). */
  origin?: TeamFileUploadSource
  concurrency?: number
  /** Backoff base for retries; tests pass 0. */
  retryDelayMs?: number
  signal?: AbortSignal
  onProgress?: (progress: TeamFileUploadProgress) => void
  /** Once the server has reserved it, e.g. to remember it for resume. */
  onReserved?: (view: TeamFileUploadView, key: string) => void | Promise<void>
}

export interface UploadedTeamFile {
  committed: TeamFileCommitted
  uploadId: string
  sha256: string
  /** Bytes the server already held from an earlier run. */
  resumedBytes: number
}

/** Hash (unless given), reserve, send the missing parts, commit. */
export async function uploadTeamFile(input: UploadTeamFileInput): Promise<UploadedTeamFile> {
  const { source, signal } = input
  const client = new TeamFilesClient({
    transport: retryingTransport(input.client.transport, {
      signal,
      ...(input.retryDelayMs !== undefined ? { retryDelayMs: input.retryDelayMs } : {}),
    }),
    orgId: input.client.orgId,
  })
  // Non-aborted client for cleanup / post-cancel server-state resolution (A09).
  const settleClient = new TeamFilesClient({
    transport: retryingTransport(input.client.transport, {
      ...(input.retryDelayMs !== undefined ? { retryDelayMs: input.retryDelayMs } : {}),
    }),
    orgId: input.client.orgId,
  })
  const digest =
    input.sha256 ??
    (await hashTeamFileSource(source, {
      signal,
      onProgress: (done, total) => input.onProgress?.({ phase: "hashing", done, total }),
    }))

  let view: TeamFileUploadView | undefined
  let key = ""

  // A06: if retrying a tracked task with a known uploadId, inspect it first so
  // an already-committed upload is recovered idempotently rather than creating
  // a new version on top of a teammate's later write.
  if (input.existingUploadId) {
    throwIfAborted(signal)
    const existing = await client
      .upload(input.workspaceId, input.existingUploadId, { signal })
      .catch(() => null)
    if (existing) {
      if (existing.committedVersionId) {
        const committed = await client.complete(
          input.workspaceId,
          existing.upload.id,
          {},
          { signal }
        )
        return {
          committed,
          uploadId: existing.upload.id,
          sha256: digest,
          resumedBytes: source.size,
        }
      }
      if (usable(existing)) {
        view = existing
        key = existing.upload.idempotencyKey
      }
    }
  }

  if (!view) {
    for (let attempt = 0; attempt < TEAM_FILES_UPLOAD_MAX_KEY_ATTEMPTS; attempt++) {
      throwIfAborted(signal)
      key = teamFileUploadKey({
        orgId: client.orgId,
        workspaceId: input.workspaceId,
        path: input.path,
        sha256: digest,
        byteLength: source.size,
        mediaType: input.mediaType,
        precondition: input.precondition,
        attempt,
      })
      const reserved = await client.reserve(
        input.workspaceId,
        {
          path: input.path,
          byteLength: source.size,
          sha256: digest,
          mediaType: input.mediaType,
          idempotencyKey: key,
          precondition: input.precondition,
          ...(input.origin ? { source: input.origin } : {}),
        },
        { signal }
      )
      if (input.reuseCommitted && reserved.committedVersionId) {
        await input.onReserved?.(reserved, key)
        const committed = await client.complete(
          input.workspaceId,
          reserved.upload.id,
          {},
          { signal }
        )
        return {
          committed,
          uploadId: reserved.upload.id,
          sha256: digest,
          resumedBytes: source.size,
        }
      }
      if (usable(reserved)) {
        view = reserved
        break
      }
    }
  }
  if (!view) {
    throw new Error("could not reserve an upload: every earlier attempt has ended; try again")
  }
  await input.onReserved?.(view, key)

  const uploadId = view.upload.id
  const partSize = view.upload.partSize
  const held = new Map(view.parts.map((part) => [part.partNumber, part.byteLength]))
  const lengthOf = (partNumber: number) =>
    Math.min(partSize, source.size - (partNumber - 1) * partSize)
  let resumedBytes = 0
  const missing: number[] = []
  if (view.upload.status === "open") {
    for (let partNumber = 1; partNumber <= view.partCount; partNumber++) {
      if (held.get(partNumber) === lengthOf(partNumber)) resumedBytes += lengthOf(partNumber)
      else missing.push(partNumber)
    }
  }

  let done = resumedBytes
  const report = () => input.onProgress?.({ phase: "sending", done, total: source.size, uploadId })
  report()
  const controller = new AbortController()
  const onOuterAbort = () => controller.abort()
  signal?.addEventListener("abort", onOuterAbort, { once: true })
  const inner = controller.signal
  const concurrency = Math.max(1, input.concurrency ?? TEAM_FILES_UPLOAD_CONCURRENCY)
  const inflight = new Set<Promise<void>>()
  let failure: unknown

  const send = async (partNumber: number) => {
    const length = lengthOf(partNumber)
    const bytes = await source.read((partNumber - 1) * partSize, length, inner)
    if (bytes.length !== length) throw new TeamFileSourceChangedError()
    await client.putPart(
      input.workspaceId,
      uploadId,
      partNumber,
      bytes,
      bytesToHex(sha256(bytes)),
      inner
    )
    done += length
    report()
  }

  try {
    for (const partNumber of missing) {
      if (failure) break
      throwIfAborted(inner)
      const task: Promise<void> = send(partNumber).then(
        () => {
          inflight.delete(task)
        },
        (error: unknown) => {
          inflight.delete(task)
          failure ??= error
          controller.abort()
        }
      )
      inflight.add(task)
      if (inflight.size >= concurrency) await Promise.race(inflight)
    }
    await Promise.all(inflight)
    if (failure) throw failure
  } catch (error) {
    controller.abort()
    await Promise.allSettled(inflight)
    if (signal?.aborted) {
      if (input.abortOnCancel) {
        await settleClient.abortUpload(input.workspaceId, uploadId).catch(() => undefined)
      }
      throw abortError()
    }
    throw failure ?? error
  } finally {
    signal?.removeEventListener("abort", onOuterAbort)
  }

  if (signal?.aborted) {
    if (input.abortOnCancel) {
      await settleClient.abortUpload(input.workspaceId, uploadId).catch(() => undefined)
    }
    throw abortError()
  }

  // F06 / A09: surface the server assembly/commit phase and reconcile cancellation
  // with server state so a committed version is never reported as "cancelled".
  input.onProgress?.({ phase: "committing", done: source.size, total: source.size, uploadId })
  try {
    const committed = await client.complete(input.workspaceId, uploadId, {}, { signal })
    return { committed, uploadId, sha256: digest, resumedBytes }
  } catch (error) {
    if (!signal?.aborted) throw error
    // Try to abort on the server first. If the server already committed,
    // recover and return the committed result so caller state matches reality.
    const abortedOnServer = await settleClient
      .abortUpload(input.workspaceId, uploadId)
      .then(() => true)
      .catch(() => false)
    if (abortedOnServer) throw abortError()
    const after = await settleClient.upload(input.workspaceId, uploadId).catch(() => null)
    if (after?.committedVersionId) {
      const committed = await settleClient.complete(input.workspaceId, uploadId)
      return { committed, uploadId, sha256: digest, resumedBytes }
    }
    throw abortError()
  }
}
