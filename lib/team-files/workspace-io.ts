/**
 * Team file bytes and a Host workspace (ADR-0262 S6): where a run input or an
 * agent's download lands, and where an agent's upload is read from.
 *
 * - **Into the workspace** ({@link workspaceFileSink}): a verified, chunked
 *   upload into the root (`fs_workspace_file_upload_*`). The bytes collect in
 *   a temp file the Host owns and appear at the path only when
 *   {@link WorkspaceFileSink.commit} finds the version's length and SHA-256,
 *   so a broken or tampered download leaves nothing behind.
 * - **Out of the workspace** ({@link workspaceFileSource}): the file read a
 *   slice at a time (`fs_read_workspace_file_chunk`), never whole. A slice
 *   that reports another size or file version means the file changed while it
 *   was read, and the upload stops instead of sending a torn copy.
 */

import { decodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"

import {
  abortWorkspaceFileUpload,
  commitWorkspaceFileUpload,
  openWorkspaceFileUpload,
  readWorkspaceFileChunk,
  statWorkspaceFile,
  WORKSPACE_CHUNK_READ_MAX_BYTES,
  writeWorkspaceFileUploadChunk,
  type WorkspaceFileUploadHandle,
} from "@/lib/files/workspace-fs"

import type { TeamFileByteSink } from "./download"
import { TeamFileSourceChangedError, type TeamFileByteSource } from "./upload"

/** Host calls the I/O goes through; tests pass fakes. */
export interface WorkspaceIoDeps {
  open: typeof openWorkspaceFileUpload
  write: typeof writeWorkspaceFileUploadChunk
  commit: typeof commitWorkspaceFileUpload
  abort: typeof abortWorkspaceFileUpload
  readChunk: typeof readWorkspaceFileChunk
  stat: typeof statWorkspaceFile
}

const HOST: WorkspaceIoDeps = {
  open: openWorkspaceFileUpload,
  write: writeWorkspaceFileUploadChunk,
  commit: commitWorkspaceFileUpload,
  abort: abortWorkspaceFileUpload,
  readChunk: readWorkspaceFileChunk,
  stat: statWorkspaceFile,
}

export interface WorkspaceFileSinkTarget {
  root: string
  relPath: string
  /** The version the bytes must turn out to be. */
  byteLength: number
  sha256: string
  /** A person chose this file (a run input): it may land at a name like `.env`. */
  allowSensitive?: boolean
  /** Publish over an existing regular file. */
  replace?: boolean
}

/** A sink that publishes into a workspace once the bytes are verified. */
export interface WorkspaceFileSink extends TeamFileByteSink {
  /** Publish the file; resolves to the SHA-256 the Host verified. */
  commit(): Promise<string>
  /** Drop what was written; safe to call more than once. */
  abort(): Promise<void>
}

/**
 * A {@link TeamFileByteSink} that writes into `target.root`. It holds nothing
 * from an earlier attempt (the Host's temp file does not outlive its handle),
 * so `downloadTeamFile` starts it from byte zero; within one download the
 * slices go out in order, at most the handle's `chunkBytes` each.
 */
export function workspaceFileSink(
  target: WorkspaceFileSinkTarget,
  deps: WorkspaceIoDeps = HOST
): WorkspaceFileSink {
  let handle: WorkspaceFileUploadHandle | null = null
  let written = 0

  const opened = async (): Promise<WorkspaceFileUploadHandle> => {
    handle ??= await deps.open(target.root, target.relPath, {
      expectedSize: target.byteLength,
      expectedSha256: target.sha256,
      ...(target.allowSensitive ? { allowSensitive: true } : {}),
      ...(target.replace ? { replace: true } : {}),
    })
    return handle
  }

  const drop = async (): Promise<void> => {
    const current = handle
    handle = null
    written = 0
    if (current) await deps.abort(current.handleId).catch(() => undefined)
  }

  return {
    held: async () => written,
    async *readHeld() {
      // Nothing outlives a handle, so nothing is ever held to hash again.
    },
    async append(bytes) {
      const current = await opened()
      const step = Math.max(1, current.chunkBytes)
      for (let offset = 0; offset < bytes.length; offset += step) {
        const slice = bytes.subarray(offset, offset + step)
        const next = await deps.write(current.handleId, written, slice)
        if (next !== written + slice.length) {
          throw new Error("the Host accepted a different number of bytes than were sent")
        }
        written = next
      }
    },
    reset: drop,
    async commit() {
      // An empty file never appended anything: open it now so it publishes.
      const current = await opened()
      handle = null
      const verified = await deps.commit(current.handleId)
      if (verified.toLowerCase() !== target.sha256.toLowerCase()) {
        throw new Error("the Host verified a different SHA-256 than the version's")
      }
      return verified
    },
    abort: drop,
  }
}

/**
 * A workspace file as a {@link TeamFileByteSource}, `size` as the caller saw
 * it. Reads of any length are served in Host-sized slices; a slice that comes
 * back short, or names another size or file version, throws
 * {@link TeamFileSourceChangedError}.
 */
export function workspaceFileSource(
  root: string,
  relPath: string,
  size: number,
  deps: Pick<WorkspaceIoDeps, "readChunk"> = HOST
): TeamFileByteSource {
  let version: string | undefined
  return {
    size,
    async read(offset, length, signal) {
      const out = new Uint8Array(length)
      let filled = 0
      while (filled < length) {
        signal?.throwIfAborted()
        const want = Math.min(WORKSPACE_CHUNK_READ_MAX_BYTES, length - filled)
        const chunk = await deps.readChunk(root, relPath, offset + filled, want)
        if (chunk.size !== size || chunk.bytesRead !== want) throw new TeamFileSourceChangedError()
        if (chunk.version !== undefined) {
          if (version !== undefined && chunk.version !== version) {
            throw new TeamFileSourceChangedError()
          }
          version = chunk.version
        }
        out.set(decodeBase64(chunk.dataBase64), filled)
        filled += want
      }
      return out
    },
  }
}

/**
 * A regular file's size in the workspace, or why it cannot be uploaded:
 * missing, a folder, or a link (which could point outside the workspace).
 */
export async function workspaceFileSize(
  root: string,
  relPath: string,
  deps: Pick<WorkspaceIoDeps, "stat"> = HOST
): Promise<{ size: number } | { problem: "missing" | "folder" | "link" }> {
  const stat = await deps.stat(root, relPath)
  if (!stat.exists) return { problem: "missing" }
  if (stat.isSymlink) return { problem: "link" }
  if (stat.isDir) return { problem: "folder" }
  return { size: stat.size }
}
