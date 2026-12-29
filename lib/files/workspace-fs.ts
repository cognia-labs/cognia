// Workspace file-tree operations exposed by the Rust `fs_*_workspace` commands.
//
// Every call goes through `transport.call` (NOT a raw `invoke`) so the same
// wrapper works on the desktop (Tauri invoke) and from a paired/remote client
// (the companion V2 API gateway) without the call site knowing which. All paths
// are `root` + `relPath` and are path-traversal checked inside Rust — a
// `relPath` that escapes `root` is rejected on-disk. A `root` may also name a
// workspace granted to a restricted paired device (`granted-workspace.ts`);
// it goes out as `workspaceId` and the Host resolves the path itself.
//
// Reads (list/stat/read) are ungated. Writes (create/delete/rename/copy/write)
// require the remote-control capability when issued from a paired device.

import { decodeBase64, encodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"

import { transport } from "@/lib/tauri"
import type { Transport } from "@/lib/tauri/transport-types"
import { parseInvokeError } from "@/lib/tauri/command-error"
import {
  fromRawWorkspaceEntry,
  fromRawWorkspaceStat,
  fromRawWorkspaceContentMatch,
  type RawWorkspaceEntry,
  type RawWorkspaceStat,
  type RawWorkspaceContentMatch,
  type WorkspaceEntry,
  type WorkspaceRoot,
  type WorkspaceStat,
  type WorkspaceContentMatch,
} from "@/lib/files/types"
import {
  assertHostPathRoot,
  parseGrantedWorkspaces,
  workspaceRootArgs,
  type GrantedWorkspace,
} from "@/lib/files/granted-workspace"
import type {
  WorkspaceWalkOptions,
  WorkspaceWalkResult,
} from "@cognia/plugin-contract/lib/files/workspace-fs"
export type {
  WorkspaceWalkOptions,
  WorkspaceWalkResult,
} from "@cognia/plugin-contract/lib/files/workspace-fs"

export interface WorkspaceContentSearchOptions {
  /** Interpret `query` as a Rust regex. Invalid patterns reject. */
  isRegex?: boolean
  /** Case-sensitive match (default: false). */
  caseSensitive?: boolean
  /** Cap the number of returned matches (Rust hard-limit: 500). */
  maxResults?: number
}

/**
 * Ask the Host which directories it will browse.
 *
 * Nothing else in this module can be called without already knowing a `root`,
 * and a client that guesses one gets a refusal it cannot act on. That is the
 * whole reason this exists: the confinement differs per Host (a headless server
 * browses only `COGNIA_WORKSPACES_DIR`, a desktop browses what the active
 * project registered) and the client has no other way to learn it.
 *
 * Resolves to an empty list rather than throwing when the Host is too old to
 * know the command. An empty list means "this Host did not say", NOT "nothing
 * is browsable", so callers must keep whatever fallback they had instead of
 * rendering a dead end.
 */
export async function listWorkspaceRoots(): Promise<WorkspaceRoot[]> {
  let report: { roots?: unknown } | null
  try {
    report = await transport.call<{ roots?: unknown } | null>("fs_workspace_roots")
  } catch {
    return []
  }
  const roots = report?.roots
  if (!Array.isArray(roots)) return []
  return roots.filter(isWorkspaceRoot)
}

/**
 * The workspaces this device may browse by grant (ADR-0245), or `null` when
 * it browses by root like any other caller.
 *
 * Asks the same `fs_workspace_roots` as {@link listWorkspaceRoots}: for a
 * restricted paired device the Host answers with no roots and names each
 * granted workspace by id, never by path. Unlike that function this one
 * throws when the call fails, because a restricted device has nothing to
 * fall back to and must be able to say the Host could not be asked.
 */
export async function listGrantedWorkspaces(): Promise<GrantedWorkspace[] | null> {
  return parseGrantedWorkspaces(await transport.call<unknown>("fs_workspace_roots"))
}

function isWorkspaceRoot(value: unknown): value is WorkspaceRoot {
  if (!value || typeof value !== "object") return false
  const candidate = value as { path?: unknown; source?: unknown }
  return (
    typeof candidate.path === "string" &&
    candidate.path.length > 0 &&
    (candidate.source === "desktop-project" || candidate.source === "headless-workspaces-dir")
  )
}

/**
 * List the immediate children of `root`/`relPath` (omit `relPath` for the root
 * itself). Non-recursive — expand one directory at a time for a lazy file tree.
 * Directories come before files, each sorted case-insensitively by name.
 * Respects `.gitignore` by default; pass `includeIgnored` to show everything.
 */
export async function listWorkspaceDir(
  root: string,
  relPath?: string,
  includeIgnored?: boolean
): Promise<WorkspaceEntry[]> {
  const raw = await transport.call<RawWorkspaceEntry[]>("fs_list_workspace_dir", {
    ...workspaceRootArgs(root),
    relPath,
    includeIgnored,
  })
  return raw.map(fromRawWorkspaceEntry)
}

export const WORKSPACE_DIR_PAGE_SIZE = 5_000

export interface WorkspaceDirPageResult {
  items: WorkspaceEntry[]
  total: number
  truncated: boolean
  nextPageToken?: string
}

/**
 * Bounded/paginated sibling of {@link listWorkspaceDir} (default/max `5_000`
 * entries per page), used by `ProjectFileTree` so large directories do not
 * serialize or mount unbounded DOM rows at once.
 */
export async function listWorkspaceDirPage(
  root: string,
  options: {
    relPath?: string
    includeIgnored?: boolean
    pageSize?: number
    pageToken?: string
  } = {}
): Promise<WorkspaceDirPageResult> {
  const raw = await transport.call<{
    items: RawWorkspaceEntry[]
    total: number
    truncated: boolean
    nextPageToken?: string
  }>("fs_list_workspace_dir_page", {
    ...workspaceRootArgs(root),
    relPath: options.relPath,
    includeIgnored: options.includeIgnored,
    pageSize: options.pageSize,
    pageToken: options.pageToken,
  })
  return {
    items: raw.items.map(fromRawWorkspaceEntry),
    total: raw.total,
    truncated: Boolean(raw.truncated),
    ...(raw.nextPageToken ? { nextPageToken: raw.nextPageToken } : {}),
  }
}

/**
 * Recursively enumerate a workspace, honouring `.gitignore`.
 *
 * The counterpart to {@link listWorkspaceDir}, which is depth-1 on purpose for
 * the file tree's lazy expansion. Use this when a consumer needs the whole
 * repository — before it existed, the only recursive walker was
 * `searchWorkspace`, capped at 200 hits.
 *
 * Caps are reported rather than silent: check `truncated` before treating the
 * result as the repository's full contents. `skippedSensitive` counts files the
 * host refused outright; that floor cannot be disabled, including by
 * `includeIgnored`.
 */
export async function walkWorkspace(
  root: string,
  options: WorkspaceWalkOptions = {}
): Promise<WorkspaceWalkResult> {
  assertHostPathRoot(root, "fs_walk_workspace")
  const raw = await transport.call<{
    entries: RawWorkspaceEntry[]
    truncated: boolean
    skippedSensitive: number
  }>("fs_walk_workspace", {
    root,
    relPath: options.relPath,
    includeIgnored: options.includeIgnored,
    includeDirs: options.includeDirs,
    maxEntries: options.maxEntries,
    maxDepth: options.maxDepth,
  })
  return {
    entries: raw.entries.map(fromRawWorkspaceEntry),
    truncated: raw.truncated,
    skippedSensitive: raw.skippedSensitive,
  }
}

/**
 * Metadata for a single workspace path. Returns `{ exists: false }` (never
 * throws) when the path is absent, so callers can probe before a create/rename.
 */
export async function statWorkspaceFile(
  root: string,
  relPath: string,
  callTransport?: Pick<Transport, "call">
): Promise<WorkspaceStat> {
  const raw = await (callTransport ?? transport).call<RawWorkspaceStat>("fs_stat_workspace_file", {
    ...workspaceRootArgs(root),
    relPath,
  })
  return fromRawWorkspaceStat(raw)
}

/**
 * Project-wide content search under `root` (respects `.gitignore`). Returns
 * per-line matches with 1-based line/column and a trimmed preview. Empty query
 * returns `[]`. Throws if `root` isn't a directory or the regex is invalid.
 */
export async function searchWorkspaceContent(
  root: string,
  query: string,
  options: WorkspaceContentSearchOptions = {}
): Promise<WorkspaceContentMatch[]> {
  const raw = await transport.call<RawWorkspaceContentMatch[]>("fs_search_content_workspace", {
    ...workspaceRootArgs(root),
    query,
    isRegex: options.isRegex,
    caseSensitive: options.caseSensitive,
    maxResults: options.maxResults,
  })
  return raw.map(fromRawWorkspaceContentMatch)
}

/** Read a text file relative to `root` (truncated to `maxBytes` when given). */
export async function readWorkspaceFile(
  root: string,
  relPath: string,
  maxBytes?: number,
  callTransport?: Pick<Transport, "call">
): Promise<string> {
  return (callTransport ?? transport).call<string>("fs_read_workspace_file", {
    ...workspaceRootArgs(root),
    relPath,
    maxBytes,
  })
}

export interface WorkspaceFileWriteResult {
  sha256: string
  size: number
  mtimeMs: number | null
}

export interface WorkspaceFileVersioned extends WorkspaceFileWriteResult {
  content: string
}

/** Read text and the hash of exactly the raw bytes decoded by the host. */
export async function readWorkspaceFileVersioned(
  root: string,
  relPath: string,
  maxBytes?: number
): Promise<WorkspaceFileVersioned> {
  return transport.call<WorkspaceFileVersioned>("fs_read_workspace_file_versioned", {
    ...workspaceRootArgs(root),
    relPath,
    maxBytes,
  })
}

/**
 * Read a workspace file's raw bytes as base64 — the binary counterpart to
 * {@link readWorkspaceFile}, for file types text cannot represent (image
 * previews). Rejects when the file exceeds `maxBytes` (or the host's hard
 * cap), so a caller can bound the frame before it is read.
 */
export async function readWorkspaceFileBase64(
  root: string,
  relPath: string,
  maxBytes?: number,
  /** Desktop-only: narrow the trusted Tauri reader to its sensitive-file floor. */
  allowSensitive?: false
): Promise<string> {
  return transport.call<string>("fs_read_workspace_file_base64", {
    ...workspaceRootArgs(root),
    relPath,
    maxBytes,
    ...(allowSensitive === false ? { allowSensitive } : {}),
  })
}

/** Largest slice {@link readWorkspaceFileChunk} returns: one share chunk (ADR-0222). */
export const WORKSPACE_CHUNK_READ_MAX_BYTES = 4 * 1024 * 1024

/** One slice of a workspace file. */
export interface WorkspaceFileChunk {
  /** The bytes read, base64. */
  dataBase64: string
  offset: number
  /** Below the requested length only at the end of the file. */
  bytesRead: number
  /** The file's size when this slice was read — compare across slices to notice a file changing. */
  size: number
  eof: boolean
  /** File mtime in milliseconds when this slice was read, if available. */
  mtimeMs?: number | null
  /** Host file-version fingerprint (`size` + `mtime` + inode/file-id metadata). */
  version?: string
}

/**
 * Read `length` bytes of a workspace file from `offset` — the streaming
 * counterpart of {@link readWorkspaceFileBase64} for files too large to read
 * whole (sharing a file uploads it chunk by chunk). The host caps `length` at
 * {@link WORKSPACE_CHUNK_READ_MAX_BYTES}; a read at or past the end resolves to
 * an empty slice with `eof`, so a loop ends on `eof` alone.
 */
export async function readWorkspaceFileChunk(
  root: string,
  relPath: string,
  offset: number,
  length: number,
  /** Desktop-only: narrow the trusted Tauri reader to its sensitive-file floor. */
  allowSensitive?: false
): Promise<WorkspaceFileChunk> {
  return transport.call<WorkspaceFileChunk>("fs_read_workspace_file_chunk", {
    ...workspaceRootArgs(root),
    relPath,
    offset,
    length,
    ...(allowSensitive === false ? { allowSensitive } : {}),
  })
}

/** An open, verified upload into a workspace (`fs_workspace_file_upload_open`). */
export interface WorkspaceFileUploadHandle {
  handleId: string
  path: string
  expectedSize: number
  /** The largest slice one `fs_workspace_file_upload_write_chunk` takes. */
  chunkBytes: number
}

export interface WorkspaceFileUploadOptions {
  expectedSize: number
  /** Lowercase hex SHA-256 the whole file must have to be published. */
  expectedSha256: string
  /** Land at a name the Host treats as sensitive (`.env`, `*.key`). */
  allowSensitive?: boolean
  /** Publish over an existing regular file instead of refusing it. */
  replace?: boolean
}

/**
 * Open a verified, chunked upload into `root`: slices go to a temp file in
 * order ({@link writeWorkspaceFileUploadChunk}), and
 * {@link commitWorkspaceFileUpload} renames it to `relPath` only if the
 * length and SHA-256 match. Nothing appears at `relPath` before then, so a
 * failed or aborted upload leaves no partial file. The same path checks as
 * {@link writeWorkspaceFile}; an existing file is refused unless `replace`.
 */
export async function openWorkspaceFileUpload(
  root: string,
  relPath: string,
  options: WorkspaceFileUploadOptions
): Promise<WorkspaceFileUploadHandle> {
  assertHostPathRoot(root, "fs_workspace_file_upload_open")
  return transport.call<WorkspaceFileUploadHandle>("fs_workspace_file_upload_open", {
    root,
    relPath,
    expectedSize: options.expectedSize,
    expectedHash: options.expectedSha256,
    ...(options.allowSensitive !== undefined ? { allowSensitive: options.allowSensitive } : {}),
    ...(options.replace !== undefined ? { replace: options.replace } : {}),
  })
}

/**
 * Append one slice (at most the handle's `chunkBytes`) at `offset`, which must
 * equal what the Host already holds. Resolves to the next offset.
 */
export async function writeWorkspaceFileUploadChunk(
  handleId: string,
  offset: number,
  bytes: Uint8Array
): Promise<number> {
  return transport.call<number>("fs_workspace_file_upload_write_chunk", {
    handleId,
    offset,
    dataBase64: encodeBase64(bytes),
    chunkHash: bytesToHex(sha256(bytes)),
  })
}

/** Publish the upload; resolves to the verified SHA-256. */
export async function commitWorkspaceFileUpload(handleId: string): Promise<string> {
  return transport.call<string>("fs_workspace_file_upload_commit", { handleId })
}

/** Drop the upload and its temp file. */
export async function abortWorkspaceFileUpload(handleId: string): Promise<void> {
  await transport.call<null>("fs_workspace_file_upload_abort", { handleId })
}

/** Write a text file relative to `root`, creating parent directories. */
export async function writeWorkspaceFile(
  root: string,
  relPath: string,
  content: string
): Promise<void> {
  await transport.call<WorkspaceFileWriteResult>("fs_write_workspace_file", {
    ...workspaceRootArgs(root),
    relPath,
    content,
  })
}

export type WorkspaceFileWritePrecondition =
  { expectedSha256: string; expectAbsent?: never } | { expectAbsent: true; expectedSha256?: never }

const WORKSPACE_FILE_CONFLICT = "workspace_file_conflict"

export class WorkspaceFileConflictError extends Error {
  readonly code = WORKSPACE_FILE_CONFLICT

  constructor(readonly currentSha256: string | null) {
    super(WORKSPACE_FILE_CONFLICT)
    this.name = "WorkspaceFileConflictError"
  }
}

/** Recognize the error returned by checked writes on either host transport. */
export function isWorkspaceFileConflict(error: unknown): error is WorkspaceFileConflictError {
  return error instanceof WorkspaceFileConflictError
}

function workspaceFileConflictFrom(error: unknown): WorkspaceFileConflictError | null {
  if (isWorkspaceFileConflict(error)) return error
  if (error && typeof error === "object" && "code" in error && "currentSha256" in error) {
    if (
      error.code === WORKSPACE_FILE_CONFLICT &&
      (error.currentSha256 === null || typeof error.currentSha256 === "string")
    ) {
      return new WorkspaceFileConflictError(error.currentSha256)
    }
  }
  // Companion errors retain code/message but discard arbitrary payload fields.
  // The stable prefix carries the hash through them and legacy Tauri strings.
  const { message } = parseInvokeError(error)
  const prefix = `${WORKSPACE_FILE_CONFLICT}:`
  if (!message.startsWith(prefix)) return null
  try {
    const payload: unknown = JSON.parse(message.slice(prefix.length))
    if (payload && typeof payload === "object" && "currentSha256" in payload) {
      if (payload.currentSha256 === null || typeof payload.currentSha256 === "string") {
        return new WorkspaceFileConflictError(payload.currentSha256)
      }
    }
  } catch {
    // A malformed payload must not be treated as "missing file": that would
    // turn an unknown failure into permission to recreate it on retry.
  }
  return null
}

/** Atomically replace a file only if the host still observes the given base. */
export async function writeWorkspaceFileChecked(
  root: string,
  relPath: string,
  content: string,
  precondition: WorkspaceFileWritePrecondition
): Promise<WorkspaceFileWriteResult> {
  try {
    return await transport.call<WorkspaceFileWriteResult>("fs_write_workspace_file", {
      ...workspaceRootArgs(root),
      relPath,
      content,
      ...precondition,
    })
  } catch (error) {
    throw workspaceFileConflictFrom(error) ?? error
  }
}

/** Create a directory (and missing parents) relative to `root`. */
export async function createWorkspaceDir(root: string, relPath: string): Promise<void> {
  await transport.call<null>("fs_create_workspace_dir", { ...workspaceRootArgs(root), relPath })
}

/**
 * Delete a file or directory relative to `root`. A non-empty directory needs
 * `recursive: true`.
 */
export async function deleteWorkspaceEntry(
  root: string,
  relPath: string,
  recursive?: boolean
): Promise<void> {
  await transport.call<null>("fs_delete_workspace_entry", {
    ...workspaceRootArgs(root),
    relPath,
    recursive,
  })
}

export interface WorkspaceTrashReceipt {
  trashId: string
  root: string
  relPath: string
  isDir: boolean
  trashedAtMs: number
}

export interface WorkspaceTrashRestoreResult {
  relPath: string
  isDir: boolean
}

/**
 * Stage a file or directory into Cognia's managed workspace trash
 * (`<data_root>/workspace-trash/`) outside the Git working tree so deletion
 * can be undone cleanly. Rejects when staging is unsupported or unsafe (e.g.
 * symlinks), allowing callers to fall back to permanent deletion.
 */
export async function trashWorkspaceEntry(
  root: string,
  relPath: string
): Promise<WorkspaceTrashReceipt> {
  return transport.call<WorkspaceTrashReceipt>("fs_trash_workspace_entry", {
    ...workspaceRootArgs(root),
    relPath,
  })
}

/** Restore a previously trashed workspace entry back to its original path. */
export async function restoreWorkspaceTrash(
  root: string,
  trashId: string
): Promise<WorkspaceTrashRestoreResult> {
  return transport.call<WorkspaceTrashRestoreResult>("fs_restore_workspace_trash", {
    ...workspaceRootArgs(root),
    trashId,
  })
}

/** Rename/move an entry within `root`. Refuses to clobber an existing dest. */
export async function renameWorkspaceEntry(
  root: string,
  fromRelPath: string,
  toRelPath: string
): Promise<void> {
  await transport.call<null>("fs_rename_workspace_entry", {
    ...workspaceRootArgs(root),
    fromRelPath,
    toRelPath,
  })
}

export interface WorkspaceCopyResult {
  skippedSymlinks: number
  skippedPaths: string[]
}

export class WorkspaceFileSourceChangedError extends Error {
  constructor(relPath: string) {
    super(`Workspace file "${relPath}" changed while being read`)
    this.name = "WorkspaceFileSourceChangedError"
  }
}

export interface WorkspaceVerifiedUploadIo {
  open: typeof openWorkspaceFileUpload
  write: typeof writeWorkspaceFileUploadChunk
  commit: typeof commitWorkspaceFileUpload
  abort: typeof abortWorkspaceFileUpload
}

const DEFAULT_VERIFIED_UPLOAD_IO: WorkspaceVerifiedUploadIo = {
  open: openWorkspaceFileUpload,
  write: writeWorkspaceFileUploadChunk,
  commit: commitWorkspaceFileUpload,
  abort: abortWorkspaceFileUpload,
}

/**
 * Upload `bytes` into `root`/`relPath` via the Host's verified temp-file
 * upload protocol, verifying chunk acceptance and the committed SHA-256 digest.
 * Aborts the temp handle on any failure.
 */
export async function uploadWorkspaceFileVerified(input: {
  root: string
  relPath: string
  bytes: Uint8Array
  expectedSha256: string
  allowSensitive?: boolean
  replace?: boolean
  io?: WorkspaceVerifiedUploadIo
}): Promise<string> {
  const io = input.io ?? DEFAULT_VERIFIED_UPLOAD_IO
  let handle: WorkspaceFileUploadHandle | null = null
  try {
    handle = await io.open(input.root, input.relPath, {
      expectedSize: input.bytes.byteLength,
      expectedSha256: input.expectedSha256,
      ...(input.allowSensitive ? { allowSensitive: true } : {}),
      ...(input.replace ? { replace: true } : {}),
    })
    const step = Math.max(1, handle.chunkBytes)
    let written = 0
    for (let offset = 0; offset < input.bytes.byteLength; offset += step) {
      const slice = input.bytes.subarray(offset, offset + step)
      const next = await io.write(handle.handleId, written, slice)
      if (next !== written + slice.byteLength) {
        throw new Error("Host accepted a different byte count than uploaded")
      }
      written = next
    }
    const handleId = handle.handleId
    handle = null
    const verified = await io.commit(handleId)
    if (verified.toLowerCase() !== input.expectedSha256.toLowerCase()) {
      throw new Error(`Host verified SHA-256 mismatch for ${input.relPath}`)
    }
    return verified.toLowerCase()
  } catch (error) {
    if (handle) {
      await io.abort(handle.handleId).catch(() => undefined)
    }
    throw error
  }
}

/**
 * Read `expectedSize` bytes from `root`/`relPath` in Host-bounded chunks while
 * verifying that file size, chunk length, and version fingerprint stay stable
 * across slices (throws `WorkspaceFileSourceChangedError` on concurrent writes).
 */
export async function readWorkspaceFileVerified(input: {
  root: string
  relPath: string
  expectedSize: number
  readChunk?: typeof readWorkspaceFileChunk
}): Promise<Uint8Array> {
  const readChunk = input.readChunk ?? readWorkspaceFileChunk
  const out = new Uint8Array(input.expectedSize)
  let offset = 0
  let version: string | undefined
  while (offset < input.expectedSize) {
    const want = Math.min(WORKSPACE_CHUNK_READ_MAX_BYTES, input.expectedSize - offset)
    const chunk = await readChunk(input.root, input.relPath, offset, want)
    if (chunk.size !== input.expectedSize || chunk.bytesRead !== want) {
      throw new WorkspaceFileSourceChangedError(input.relPath)
    }
    if (chunk.version !== undefined) {
      if (version !== undefined && chunk.version !== version) {
        throw new WorkspaceFileSourceChangedError(input.relPath)
      }
      version = chunk.version
    }
    const decoded = decodeBase64(chunk.dataBase64)
    if (decoded.byteLength !== want) {
      throw new WorkspaceFileSourceChangedError(input.relPath)
    }
    out.set(decoded, offset)
    offset += want
  }
  return out
}

/**
 * Copy an entry within `root`. A directory needs `recursive: true`. Refuses to
 * clobber an existing dest or copy a directory into itself/descendants, and
 * reports any nested symlinks that were skipped.
 */
export async function copyWorkspaceEntry(
  root: string,
  fromRelPath: string,
  toRelPath: string,
  recursive?: boolean
): Promise<WorkspaceCopyResult> {
  const result = await transport.call<WorkspaceCopyResult | null>("fs_copy_workspace_entry", {
    ...workspaceRootArgs(root),
    fromRelPath,
    toRelPath,
    recursive,
  })
  return {
    skippedSymlinks: result?.skippedSymlinks ?? 0,
    skippedPaths: Array.isArray(result?.skippedPaths) ? result.skippedPaths : [],
  }
}
