// Turning what the user picked in a conversation's FileSpace into the files a
// share carries (ADR-0222 §6.3).
//
// A selection is FileSpace paths — files, directories, or a whole mount.
// Directories are snapshotted as their current file list: on a disk mount
// through the ignore-aware walk (`walkWorkspaceTree`), which already drops
// the sensitive floor and counts what it dropped; on a Dexie mount (uploads,
// artifacts) by listing its rows. A file picked on its own is never dropped
// silently: one the floor refuses comes back flagged `sensitive`, and the
// dialog shares it only with an explicit per-file opt-in.
//
// Nothing is read here beyond metadata. Each candidate opens its bytes lazily
// (`open`) when the share is actually created.

import { walkWorkspaceTree, type WorkspaceTreeWalk } from "@/lib/files/workspace-walk"
import { mediaTypeForFileName } from "@/lib/utils/media-type"
import { statWorkspaceFile } from "@/lib/files/workspace-fs"
import { getDb } from "@/lib/db/schema"
import { getSessionAsset } from "@/lib/db/session-assets"
import { isSensitivePath } from "@/lib/filespace/sensitive"
import {
  findDexieEntry,
  listFileSpaceDexieEntries,
  type FileSpaceDexieListing,
} from "@/lib/filespace/sources"
import { joinFileSpacePath, locateFileSpacePath } from "@/lib/filespace/paths"
import type {
  ConversationFileSpace,
  FileSpaceDexieEntry,
  FileSpaceMount,
  FileSpacePath,
} from "@/types/filespace"

import {
  SHARE_MAX_BLOBS,
  SHARE_MAX_BLOB_BYTES,
  SHARE_MAX_TOTAL_BLOB_BYTES,
  shareBlobStoredBytes,
} from "./blob-crypto"
import type { LibraryItemSource } from "@/lib/db/files-library-items"
import { isImageMediaType, originalMediaKey } from "@/lib/files-library/aggregate"
import { workspaceFileSourceId } from "@/lib/files-library/workspace-files"
import type { ShareBlobSource } from "./blobs"
import { blobShareSource, textShareSource, workspaceShareSource } from "./file-sources"

/** One file the share would carry. */
export interface ShareFileCandidate {
  path: FileSpacePath
  name: string
  mime: string
  size: number
  /** Refused by the sensitive floor; shared only after an explicit opt-in. */
  sensitive: boolean
  /** Files library identity when this candidate maps to a Files item. */
  librarySource?: LibraryItemSource
  /**
   * The conversations this file came from, when the picker knows them per file
   * (Files, whose items come from many). The link then remembers the
   * conversations of the files it carries, personal ones included.
   */
  sourceSessionIds?: readonly string[]
  /** Open the bytes. Rejects when they are gone. */
  open: () => Promise<ShareBlobSource>
}

/** Why a selected path contributed no files, or not all of them. */
export type ShareSelectionIssueReason =
  | "not-found"
  | "outside"
  | "offline"
  | "no-backend"
  | "source-unavailable"
  | "unreadable"
  | "too-many-files"
  | "too-deep"

export interface ShareSelectionIssue {
  path: FileSpacePath
  reason: ShareSelectionIssueReason
}

export interface ExpandedShareSelection {
  /** Sorted by path, each path once. */
  files: ShareFileCandidate[]
  /** Files a directory walk withheld under the sensitive floor. */
  skippedSensitive: number
  /**
   * A chosen folder's list stops early, so this is not what was chosen and
   * must not be shared as if it were. Its issue says which folder and why.
   */
  truncated: boolean
  issues: ShareSelectionIssue[]
}

/** Raised when a candidate's bytes are gone by the time it is opened. */
export class ShareFileSourceUnavailableError extends Error {
  constructor(readonly path: string) {
    super(`${path} is no longer available to share`)
    this.name = "ShareFileSourceUnavailableError"
  }
}

/** The media type a shared file is served as, from its name. */
export const mimeForFileName = mediaTypeForFileName

export interface FileSelectionDeps {
  statWorkspaceFile: typeof statWorkspaceFile
  walkWorkspaceTree: typeof walkWorkspaceTree
  listFileSpaceDexieEntries: typeof listFileSpaceDexieEntries
  getSessionAsset: typeof getSessionAsset
  getArtifactContent: (artifactId: string) => Promise<string | undefined>
}

export const defaultFileSelectionDeps: FileSelectionDeps = {
  statWorkspaceFile,
  walkWorkspaceTree,
  listFileSpaceDexieEntries,
  getSessionAsset,
  getArtifactContent: async (artifactId) => (await getDb().artifacts.get(artifactId))?.content,
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1)
}

function diskIssue(mount: FileSpaceMount): ShareSelectionIssueReason | null {
  if (mount.status === "available" && mount.hostPath) return null
  if (mount.statusReason === "no-fs-backend") return "no-backend"
  if (mount.status === "offline") return "offline"
  return "not-found"
}

/**
 * Expand a FileSpace selection into the files a share would carry. Every pick
 * is read on its own: one that contributes nothing, or not everything, is
 * named in `issues` and takes nothing away from the others. A folder's walk
 * stops one file past what a share may hold, so a whole-repository pick
 * cannot walk forever.
 */
export async function expandShareSelection(
  space: ConversationFileSpace,
  paths: readonly FileSpacePath[],
  deps: FileSelectionDeps = defaultFileSelectionDeps
): Promise<ExpandedShareSelection> {
  const files = new Map<FileSpacePath, ShareFileCandidate>()
  const issues: ShareSelectionIssue[] = []
  let skippedSensitive = 0
  let truncated = false
  let dexie: FileSpaceDexieListing | null = null

  const add = (candidate: ShareFileCandidate) => {
    if (!files.has(candidate.path)) files.set(candidate.path, candidate)
  }

  const dexieLibrarySource = (entry: FileSpaceDexieEntry): LibraryItemSource | undefined => {
    if (entry.mountId === "artifacts") {
      return {
        kind: "artifact",
        sourceId: entry.sourceId,
        originSessionId: space.sessionId,
      }
    }
    if (!entry.contentHash) return undefined
    if (isImageMediaType(entry.mediaType)) {
      return {
        kind: "image",
        sourceId: entry.contentHash,
        originSessionId: space.sessionId,
        mediaHash: entry.contentHash,
      }
    }
    return {
      kind: "session-upload",
      sourceId: entry.contentHash,
      originSessionId: space.sessionId,
      mediaHash: originalMediaKey(entry.contentHash),
    }
  }

  const dexieCandidate = (entry: FileSpaceDexieEntry): ShareFileCandidate => {
    const librarySource = dexieLibrarySource(entry)
    return {
      path: entry.path,
      name: entry.name,
      mime: entry.mediaType || mimeForFileName(entry.name),
      size: entry.size,
      sensitive: isSensitivePath(entry.path),
      ...(librarySource ? { librarySource } : {}),
      open: async () => {
        if (entry.mountId === "uploads") {
          const asset = await deps.getSessionAsset(space.sessionId, entry.sourceId)
          if (!asset) throw new ShareFileSourceUnavailableError(entry.path)
          return blobShareSource(asset.blob)
        }
        const content = await deps.getArtifactContent(entry.sourceId)
        if (content === undefined) throw new ShareFileSourceUnavailableError(entry.path)
        return textShareSource(content)
      },
    }
  }

  for (const path of paths) {
    const located = locateFileSpacePath(space, path)
    if (!located) {
      issues.push({ path, reason: "outside" })
      continue
    }
    const { mount, relPath } = located

    if (mount.backing === "dexie") {
      dexie ??= await deps.listFileSpaceDexieEntries(space.sessionId)
      const entries = mount.id === "uploads" ? dexie.uploads : dexie.artifacts
      if (relPath === "") {
        for (const entry of entries) {
          if (isSensitivePath(entry.path)) {
            skippedSensitive++
            continue
          }
          if (!entry.sourceAvailable) {
            issues.push({ path: entry.path, reason: "source-unavailable" })
            continue
          }
          add(dexieCandidate(entry))
        }
        continue
      }
      const entry = findDexieEntry(entries, path)
      if (!entry) issues.push({ path, reason: "not-found" })
      else if (!entry.sourceAvailable) issues.push({ path, reason: "source-unavailable" })
      else add(dexieCandidate(entry))
      continue
    }

    const blocked = diskIssue(mount)
    if (blocked) {
      issues.push({ path, reason: blocked })
      continue
    }
    const root = mount.hostPath!
    const diskCandidate = (rel: string, size: number): ShareFileCandidate | null => {
      const candidatePath = joinFileSpacePath(mount.virtualPath, rel)
      if (!candidatePath) return null
      const name = baseName(rel)
      const mime = mimeForFileName(name)
      return {
        path: candidatePath,
        name,
        mime,
        size,
        sensitive: isSensitivePath(rel),
        librarySource: {
          kind: "workspace-file",
          sourceId: workspaceFileSourceId(space.sessionId, root, rel),
          originSessionId: space.sessionId,
          snapshot: {
            title: name,
            mediaType: mime,
            byteSize: size,
            workspace: {
              sessionId: space.sessionId,
              workspaceRoot: root,
              executionRoot: root,
              relPath: rel,
            },
          },
        },
        open: async () => workspaceShareSource(root, rel, size, candidatePath),
      }
    }

    let walk: WorkspaceTreeWalk
    try {
      const stat = relPath === "" ? null : await deps.statWorkspaceFile(root, relPath)
      if (stat && !stat.exists) {
        issues.push({ path, reason: "not-found" })
        continue
      }
      if (stat && !stat.isDir) {
        const candidate = diskCandidate(relPath, stat.size)
        if (candidate) add(candidate)
        continue
      }
      walk = await deps.walkWorkspaceTree(root, {
        relPath: relPath || undefined,
        includeIgnored: false,
        maxEntries: SHARE_MAX_BLOBS + 1,
        sensitiveFloor: true,
      })
    } catch {
      issues.push({ path, reason: "unreadable" })
      continue
    }
    skippedSensitive += walk.skippedSensitive
    if (walk.truncated) {
      truncated = true
      issues.push({ path, reason: walk.truncatedBy === "depth" ? "too-deep" : "too-many-files" })
    }
    for (const entry of walk.entries) {
      if (entry.isDir) continue
      // The walk applies the floor itself; this catches a walk that started
      // inside a refused directory on a Host whose floor predates the list.
      if (isSensitivePath(entry.relPath)) {
        skippedSensitive++
        continue
      }
      const candidate = diskCandidate(entry.relPath, entry.size)
      if (candidate) add(candidate)
    }
  }

  const sorted = [...files.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  )
  return { files: sorted, skippedSensitive, truncated, issues }
}

/** A share that would exceed what the server accepts. */
export type ShareSelectionLimitViolation =
  | { kind: "too-many-files"; count: number; max: number }
  | { kind: "file-too-large"; path: string; size: number; max: number }
  | { kind: "total-too-large"; total: number; max: number }

/**
 * Check the files a share will carry against the server's limits: file
 * count, per-file size, and the ciphertext total the server's quota counts.
 */
export function checkShareSelectionLimits(
  files: readonly { path: string; size: number }[],
  limits?: {
    maxBlobBytes: number
    maxShareBlobBytes: number
    maxBlobsPerShare: number
    availableBlobBytes?: number
  }
): ShareSelectionLimitViolation[] {
  const fileCount = Math.min(SHARE_MAX_BLOBS, limits?.maxBlobsPerShare ?? Infinity)
  const fileBytes = Math.min(SHARE_MAX_BLOB_BYTES, limits?.maxBlobBytes ?? Infinity)
  const totalBytes = Math.min(
    SHARE_MAX_TOTAL_BLOB_BYTES,
    limits?.maxShareBlobBytes ?? Infinity,
    limits?.availableBlobBytes ?? Infinity
  )
  const violations: ShareSelectionLimitViolation[] = []
  if (files.length > fileCount) {
    violations.push({ kind: "too-many-files", count: files.length, max: fileCount })
  }
  let total = 0
  for (const file of files) {
    if (file.size > fileBytes) {
      violations.push({
        kind: "file-too-large",
        path: file.path,
        size: file.size,
        max: fileBytes,
      })
    }
    total += shareBlobStoredBytes(file.size)
  }
  if (total > totalBytes) {
    violations.push({ kind: "total-too-large", total, max: totalBytes })
  }
  return violations
}
