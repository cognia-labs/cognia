/**
 * Turn-scoped deliverable registration and immutable freezing.
 *
 * Agents write files anywhere in their working directory during a run —
 * temporary scripts, logs, intermediate CSVs, and final outputs. Scanning the
 * workspace automatically would leak intermediate files and race with workspace
 * lease settlement. Instead, an agent explicitly declares each deliverable via
 * `deliver_file`.
 *
 * Reuses existing foundation primitives instead of reimplementing them:
 * - `lib/files/sensitive-paths.ts` (`isSensitivePath`) for the sensitive floor;
 * - `lib/files/workspace-fs.ts` (`statWorkspaceFile`, `readWorkspaceFileVerified`)
 *   for symlink/dir checks and version-stable chunked reads;
 * - `lib/utils/media-type.ts` (`mediaTypeForFileName`) for MIME lookup;
 * - `lib/security/upload-content-inspection.ts` (`inspectUploadContent`) for
 *   OOXML/PDF/SVG/tar/OLE/RTF structural & security validation (executables,
 *   EICAR, zip bombs, zip-slip, VBA macros);
 * - `@cognia/document/support-matrix` (`detectDocumentTypeFromFilename`,
 *   `isBinaryDocumentType`, `getFilenameExtension`) + `processDocumentAsync`
 *   for document parsing & outbound PII scanning;
 * - `lib/db/session-assets.ts` (`putSessionAsset`, `getSessionAsset`) for
 *   immutable content-addressed freezing.
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import {
  detectDocumentTypeFromFilename,
  getFilenameExtension,
  isBinaryDocumentType,
} from "@cognia/document/support-matrix"
import { hasNoLeakingPii } from "@cognia/redact"

import { getSubagentApprovalRoute } from "@/lib/ai/agent/execution/delegation/subagent-approval-routes"
import { getSessionAsset, putSessionAsset } from "@/lib/db/session-assets"
import { isSensitivePath } from "@/lib/files/sensitive-paths"
import {
  readWorkspaceFileChunk,
  readWorkspaceFileVerified,
  statWorkspaceFile,
  WorkspaceFileSourceChangedError,
} from "@/lib/files/workspace-fs"
import { sanitizeRunInputFilename } from "@/lib/execution/run-file-inputs"
import {
  inspectUploadContent,
  UploadContentInspectionError,
} from "@/lib/security/upload-content-inspection"
import { mediaTypeForFileName } from "@/lib/utils/media-type"
import type { FileHandoffItem } from "@/types/execution/file-handoff"

/** Telegram Bot API `sendDocument` ceiling (50 MiB) and safe default cap. */
export const DEFAULT_DELIVERABLE_MAX_BYTES = 50 * 1024 * 1024
export const MAX_DELIVERABLES_PER_RUN = 10

export function inferDeliverableMimeType(filename: string, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim()
  return mediaTypeForFileName(filename)
}

export function isValidRelativeWorkspacePath(relPath: string): boolean {
  const trimmed = relPath.trim()
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    return false
  }
  return trimmed
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..")
}

function hasMagic(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.byteLength < prefix.length) return false
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix[i]) return false
  }
  return true
}

/**
 * Inspect deliverable bytes via the shared `inspectUploadContent` security
 * validator (OOXML `[Content_Types].xml` + `xl/`/`word/`/`ppt/`, PDF, SVG,
 * executables/EICAR, zip bombs, zip-slip, VBA macros, tar/OLE/RTF), plus
 * magic-byte checks for plain `.zip` and raster images (PNG/JPEG).
 */
export function validateDeliverableContainer(filename: string, bytes: Uint8Array): string | null {
  if (bytes.byteLength === 0) return "file is empty"
  const ext = getFilenameExtension(filename)

  // Plain `.zip` archives are outside `inspectUploadContent`'s OOXML/ODF allowlist,
  // so verify ZIP header directly while still refusing executables.
  if (ext === "zip") {
    const isZip =
      hasMagic(bytes, [0x50, 0x4b, 0x03, 0x04]) || hasMagic(bytes, [0x50, 0x4b, 0x05, 0x06])
    return isZip ? null : `file "${filename}" is not a valid ZIP archive`
  }

  try {
    inspectUploadContent({
      name: filename,
      declaredMediaType: mediaTypeForFileName(filename),
      bytes,
    })
  } catch (error) {
    if (error instanceof UploadContentInspectionError) {
      return `file "${filename}" failed content inspection (${error.code})`
    }
    return `file "${filename}" failed content inspection`
  }

  if (ext === "png" && !hasMagic(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return `file "${filename}" does not have a valid PNG header`
  }
  if ((ext === "jpg" || ext === "jpeg") && !hasMagic(bytes, [0xff, 0xd8, 0xff])) {
    return `file "${filename}" does not have a valid JPEG header`
  }
  return null
}

async function defaultExtractTextForValidation(
  bytes: Uint8Array,
  filename: string
): Promise<{ text: string | null; parseError?: string }> {
  const docType = detectDocumentTypeFromFilename(filename)
  if (docType === "unknown") return { text: null }
  if (!isBinaryDocumentType(docType)) {
    return { text: new TextDecoder("utf-8", { fatal: false }).decode(bytes) }
  }
  try {
    const { processDocumentAsync } = await import("@cognia/document/document-processor")
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    ) as ArrayBuffer
    const processed = await processDocumentAsync(`deliverable:${filename}`, filename, buffer)
    return { text: processed.content ?? "" }
  } catch (error) {
    return {
      text: null,
      parseError: error instanceof Error ? error.message : String(error),
    }
  }
}

export interface DeliverableWorkspaceIo {
  stat: typeof statWorkspaceFile
  readChunk: typeof readWorkspaceFileChunk
}

const DEFAULT_WORKSPACE_IO: DeliverableWorkspaceIo = {
  stat: statWorkspaceFile,
  readChunk: readWorkspaceFileChunk,
}

export type DeliverableErrorCode =
  | "scope_closed"
  | "limit_reached"
  | "invalid_arguments"
  | "no_workspace"
  | "invalid_path"
  | "sensitive_path"
  | "not_found"
  | "is_directory"
  | "symlink_refused"
  | "empty_file"
  | "too_large"
  | "source_changed"
  | "invalid_file_format"
  | "pii_blocked"
  | "unauthorized_asset"
  | "storage_failed"

export interface RegisterDeliverableRequest {
  path?: string
  assetId?: string
  filename?: string
  mimeType?: string
  caption?: string
}

export type RegisterDeliverableResult =
  | { ok: true; deliverable: FileHandoffItem; deduplicated?: boolean }
  | { ok: false; code: DeliverableErrorCode; message: string }

export interface DeliverableTurnScopeInput {
  /** Execution session id that invokes `deliver_file`. */
  sessionId: string
  /** Session that owns the persisted `SessionAsset` rows (defaults to `sessionId`). */
  storageSessionId?: string
  executionRunId: string
  /** Real working directory root for this run (e.g. bundle turn alias). */
  cwd?: string
  maxBytes?: number
  originConversationKey?: string
  /** Existing session asset ids explicitly authorized for relay by this turn. */
  allowRelayAssetIds?: Iterable<string>
  /** When true (default), run content-level PII scanning on extractable deliverables. */
  piiCheckEnabled?: boolean
  io?: DeliverableWorkspaceIo
  putAsset?: typeof putSessionAsset
  getAsset?: typeof getSessionAsset
  extractText?: (
    bytes: Uint8Array,
    filename: string
  ) => Promise<{ text: string | null; parseError?: string }>
}

export interface DeliverableTurnScope {
  readonly sessionId: string
  readonly storageSessionId: string
  readonly executionRunId: string
  readonly originConversationKey?: string
  register(request: RegisterDeliverableRequest): Promise<RegisterDeliverableResult>
  allowRelayAsset(assetId: string): void
  deliverables(): FileHandoffItem[]
  close(): void
}

const scopesBySession = new Map<string, DeliverableTurnScope>()
const scopesByRunId = new Map<string, DeliverableTurnScope>()

function deliverableAssetId(executionRunId: string, index: number, sha256Hex: string): string {
  const cleanRun = executionRunId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64)
  return `deliverable:${cleanRun}:${index}:${sha256Hex.slice(0, 12)}`
}

export function openDeliverableTurnScope(input: DeliverableTurnScopeInput): DeliverableTurnScope {
  const storageSessionId = input.storageSessionId ?? input.sessionId
  const maxBytes = input.maxBytes ?? DEFAULT_DELIVERABLE_MAX_BYTES
  const io = input.io ?? DEFAULT_WORKSPACE_IO
  const putAsset = input.putAsset ?? putSessionAsset
  const getAsset = input.getAsset ?? getSessionAsset
  const extractText = input.extractText ?? defaultExtractTextForValidation
  const piiCheckEnabled = input.piiCheckEnabled !== false
  const allowedRelayIds = new Set<string>(input.allowRelayAssetIds ?? [])
  const recorded: FileHandoffItem[] = []
  let closed = false

  const fail = (code: DeliverableErrorCode, message: string): RegisterDeliverableResult => ({
    ok: false,
    code,
    message,
  })

  const scope: DeliverableTurnScope = {
    sessionId: input.sessionId,
    storageSessionId,
    executionRunId: input.executionRunId,
    ...(input.originConversationKey ? { originConversationKey: input.originConversationKey } : {}),

    allowRelayAsset(assetId: string) {
      if (assetId.trim()) allowedRelayIds.add(assetId.trim())
    },

    deliverables() {
      return recorded.map((item) => ({ ...item }))
    },

    close() {
      closed = true
      if (scopesBySession.get(input.sessionId) === scope) {
        scopesBySession.delete(input.sessionId)
      }
      if (scopesByRunId.get(input.executionRunId) === scope) {
        scopesByRunId.delete(input.executionRunId)
      }
    },

    async register(request: RegisterDeliverableRequest): Promise<RegisterDeliverableResult> {
      if (closed) return fail("scope_closed", "deliverable scope is already closed for this turn")
      if (recorded.length >= MAX_DELIVERABLES_PER_RUN) {
        return fail(
          "limit_reached",
          `at most ${MAX_DELIVERABLES_PER_RUN} files can be delivered in one turn`
        )
      }

      const hasPath = typeof request.path === "string" && request.path.trim().length > 0
      const hasAssetId = typeof request.assetId === "string" && request.assetId.trim().length > 0
      if (hasPath === hasAssetId) {
        return fail("invalid_arguments", "deliver_file requires exactly one of `path` or `assetId`")
      }

      const caption =
        typeof request.caption === "string" && request.caption.trim()
          ? request.caption.trim().slice(0, 1024)
          : undefined
      if (piiCheckEnabled && caption && !hasNoLeakingPii(caption)) {
        return fail("pii_blocked", "deliverable caption rejected by outbound PII gate")
      }

      if (hasAssetId) {
        const targetAssetId = request.assetId!.trim()
        if (!allowedRelayIds.has(targetAssetId)) {
          return fail(
            "unauthorized_asset",
            `asset "${targetAssetId}" is not authorized for delivery in this turn`
          )
        }
        const stored = await getAsset(storageSessionId, targetAssetId)
        if (!stored) {
          return fail("not_found", `asset "${targetAssetId}" could not be found`)
        }
        const bytes = new Uint8Array(await stored.blob.arrayBuffer())
        if (bytes.byteLength === 0) return fail("empty_file", "referenced asset is empty")
        if (bytes.byteLength > maxBytes) {
          return fail("too_large", `asset exceeds ${maxBytes}-byte delivery limit`)
        }
        const digest = bytesToHex(sha256(bytes))
        if (digest.toLowerCase() !== stored.contentHash.toLowerCase()) {
          return fail("storage_failed", "referenced asset failed SHA-256 integrity check")
        }
        const filename = sanitizeRunInputFilename(
          request.filename?.trim() || stored.filename,
          recorded.length
        )
        if (piiCheckEnabled && !hasNoLeakingPii(filename)) {
          return fail("pii_blocked", "deliverable filename rejected by outbound PII gate")
        }
        const containerErr = validateDeliverableContainer(filename, bytes)
        if (containerErr) return fail("invalid_file_format", containerErr)
        const existing = recorded.find(
          (item) => item.sha256 === digest && item.filename === filename
        )
        if (existing) return { ok: true, deliverable: { ...existing }, deduplicated: true }
        const item: FileHandoffItem = {
          assetId: stored.assetId,
          sessionId: storageSessionId,
          filename,
          mediaType: inferDeliverableMimeType(filename, request.mimeType || stored.mediaType),
          byteSize: bytes.byteLength,
          sha256: digest,
          permission: "deliver",
          ...(caption ? { caption } : {}),
          provenance: {
            sourceRunId: input.executionRunId,
            ...(input.originConversationKey
              ? { originConversationKey: input.originConversationKey }
              : {}),
          },
        }
        recorded.push(item)
        return { ok: true, deliverable: { ...item } }
      }

      const relPath = request.path!.trim()
      if (!isValidRelativeWorkspacePath(relPath)) {
        return fail(
          "invalid_path",
          `deliver_file path "${relPath}" must be a clean relative path inside the working directory`
        )
      }
      if (isSensitivePath(relPath)) {
        return fail("sensitive_path", `deliver_file refused sensitive path "${relPath}"`)
      }
      if (!input.cwd || !input.cwd.trim()) {
        return fail("no_workspace", "this run has no working directory to read deliverables from")
      }

      let stat: Awaited<ReturnType<typeof statWorkspaceFile>>
      try {
        stat = await io.stat(input.cwd, relPath)
      } catch (error) {
        return fail(
          "storage_failed",
          `failed to stat "${relPath}": ${error instanceof Error ? error.message : String(error)}`
        )
      }
      if (!stat.exists) return fail("not_found", `file "${relPath}" does not exist`)
      if (stat.isSymlink) {
        return fail("symlink_refused", `symlinks cannot be delivered: "${relPath}"`)
      }
      if (stat.isDir) return fail("is_directory", `directories cannot be delivered: "${relPath}"`)
      if (stat.size <= 0) return fail("empty_file", `file "${relPath}" is empty`)
      if (stat.size > maxBytes) {
        return fail(
          "too_large",
          `file "${relPath}" (${stat.size} bytes) exceeds the ${maxBytes}-byte delivery limit`
        )
      }

      let bytes: Uint8Array
      try {
        bytes = await readWorkspaceFileVerified({
          root: input.cwd,
          relPath,
          expectedSize: stat.size,
          readChunk: io.readChunk,
        })
      } catch (error) {
        if (error instanceof WorkspaceFileSourceChangedError) {
          return fail(
            "source_changed",
            `file "${relPath}" changed while being read; retry once writes settle`
          )
        }
        return fail(
          "storage_failed",
          `failed to read "${relPath}": ${error instanceof Error ? error.message : String(error)}`
        )
      }

      const rawFilename = request.filename?.trim() || relPath.split("/").pop() || "deliverable"
      const filename = sanitizeRunInputFilename(rawFilename, recorded.length)
      if (piiCheckEnabled && !hasNoLeakingPii(filename)) {
        return fail("pii_blocked", "deliverable filename rejected by outbound PII gate")
      }

      const containerErr = validateDeliverableContainer(filename, bytes)
      if (containerErr) {
        return fail("invalid_file_format", containerErr)
      }

      const extracted = await extractText(bytes, filename)
      if (extracted.parseError) {
        return fail(
          "invalid_file_format",
          `file "${filename}" could not be parsed as a valid document: ${extracted.parseError}`
        )
      }
      if (piiCheckEnabled && extracted.text && !hasNoLeakingPii(extracted.text)) {
        return fail(
          "pii_blocked",
          `file "${filename}" contains leakable PII and was blocked before delivery`
        )
      }

      const digest = bytesToHex(sha256(bytes))
      const existing = recorded.find((item) => item.sha256 === digest && item.filename === filename)
      if (existing) {
        return { ok: true, deliverable: { ...existing }, deduplicated: true }
      }

      const mediaType = inferDeliverableMimeType(filename, request.mimeType)
      const assetId = deliverableAssetId(input.executionRunId, recorded.length, digest)
      try {
        const blob = new Blob(
          [
            bytes.buffer.slice(
              bytes.byteOffset,
              bytes.byteOffset + bytes.byteLength
            ) as ArrayBuffer,
          ],
          { type: mediaType }
        )
        const stored = await putAsset({
          sessionId: storageSessionId,
          assetId,
          blob,
          filename,
          mediaType,
        })
        const item: FileHandoffItem = {
          assetId: stored.assetId,
          sessionId: storageSessionId,
          filename: stored.filename,
          mediaType: stored.mediaType,
          byteSize: stored.byteSize,
          sha256: stored.contentHash.toLowerCase(),
          permission: "deliver",
          ...(caption ? { caption } : {}),
          provenance: {
            sourceRunId: input.executionRunId,
            ...(input.originConversationKey
              ? { originConversationKey: input.originConversationKey }
              : {}),
          },
        }
        recorded.push(item)
        return { ok: true, deliverable: { ...item } }
      } catch (error) {
        return fail(
          "storage_failed",
          `failed to freeze deliverable "${filename}": ${error instanceof Error ? error.message : String(error)}`
        )
      }
    },
  }

  scopesBySession.set(input.sessionId, scope)
  scopesByRunId.set(input.executionRunId, scope)
  return scope
}

export function findDeliverableTurnScope(
  sessionId: string,
  executionRunId?: string
): DeliverableTurnScope | undefined {
  if (executionRunId && scopesByRunId.has(executionRunId)) {
    return scopesByRunId.get(executionRunId)
  }
  const bySession = scopesBySession.get(sessionId)
  if (bySession) return bySession
  const subagentRoute = getSubagentApprovalRoute(sessionId)
  if (subagentRoute?.runId) {
    return (
      scopesByRunId.get(subagentRoute.runId) ??
      scopesByRunId.get(`execution:job:${subagentRoute.runId}`)
    )
  }
  return undefined
}

export function __resetDeliverableScopesForTesting(): void {
  scopesBySession.clear()
  scopesByRunId.clear()
}
