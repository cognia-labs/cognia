/**
 * "Save to team files" (ADR-0262 S5): put bytes from somewhere else in the app
 * (a Files item, a conversation's file, a live-shared session file) at a path
 * of a workspace, as a new version of what is there or as a new file.
 *
 * The bytes are read only when the save runs, so the dialog never holds them.
 * A new version builds on the version the save read just before uploading;
 * a change in between is a conflict, reported, never overwritten.
 */

import { FilesBackendError } from "@/lib/files-library/ops"
import { mediaTypeForFileName } from "@/lib/utils/media-type"

import type { TeamFilesClient } from "./client"
import { inFilesTerms } from "./files-entries"
import { joinTeamPath, normalizeTeamPath, teamPathName } from "./location"
import { blobByteSource, uploadTeamFile, type TeamFileUploadProgress } from "./upload"

/** The largest file a save reads into memory (the page's download ceiling). */
export const TEAM_FILES_SAVE_MAX_BYTES = 2 * 1024 * 1024 * 1024

/** What happens at a path that holds a file: a new version of it, or a new file beside it. */
export type TeamSaveChoice = "new-version" | "new-file"

/** Task-scoped retry state kept across retries of one save (A06 / F06). */
export interface TeamSaveAttemptState {
  precondition?: import("@/types/team-files").TeamFilePrecondition
  newVersion?: boolean
  sha256?: string
  uploadId?: string
}

export interface SaveToTeamFilesInput {
  client: TeamFilesClient
  workspaceId: string
  /** The normalized target path. */
  path: string
  read: (signal: AbortSignal) => Promise<Blob>
  mediaType?: string
  choice: TeamSaveChoice
  /** Base version observed when the conflict dialog was shown (F08 TOCTOU fix). */
  expectedBaseVersionId?: string
  /** Shared across retries of the same transfer task (A06 / F06). */
  attemptState?: TeamSaveAttemptState
  signal: AbortSignal
  onProgress?: (progress: { loadedBytes: number; totalBytes: number }) => void
  onPhase?: (phase: "hashing" | "sending" | "committing") => void
}

export interface SavedToTeamFiles {
  path: string
  versionId: string
  /** A new version of a file that was already there. */
  newVersion: boolean
}

/** The path for a file named `name` in `folder`, or a refusal for a name that is not one segment. */
export function teamSavePath(folder: string, name: string): string {
  const trimmed = name.trim()
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new FilesBackendError("team_files_bad_name")
  }
  try {
    return normalizeTeamPath(joinTeamPath(folder, trimmed))
  } catch {
    throw new FilesBackendError("team_files_bad_name")
  }
}

/** `report (2).pdf` for the `n`th try of `report.pdf`. */
export function numberedTeamName(name: string, n: number): string {
  const dot = name.lastIndexOf(".")
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`
}

/** The first `name (n)` beside `path` that holds nothing. */
export async function freeTeamPath(
  client: TeamFilesClient,
  workspaceId: string,
  path: string
): Promise<string> {
  const slash = path.lastIndexOf("/")
  const folder = slash < 0 ? "" : path.slice(0, slash)
  const name = teamPathName(path)
  for (let n = 1; n < 1000; n++) {
    const candidate = teamSavePath(folder, numberedTeamName(name, n))
    const taken = await inFilesTerms(() => client.lookup(workspaceId, candidate))
    if (!taken) return candidate
  }
  throw new FilesBackendError("team_files_path_taken")
}

export async function saveToTeamFiles(input: SaveToTeamFilesInput): Promise<SavedToTeamFiles> {
  const { client, workspaceId, path, signal } = input
  const state: TeamSaveAttemptState = input.attemptState ?? {}
  const blob = await input.read(signal)
  if (blob.size > TEAM_FILES_SAVE_MAX_BYTES)
    throw new FilesBackendError("team_files_page_too_large")
  if (!state.precondition) {
    if (input.choice === "new-version") {
      if (input.expectedBaseVersionId) {
        // F08: pin to the exact version the user confirmed in the conflict dialog.
        state.precondition = { kind: "baseVersion", versionId: input.expectedBaseVersionId }
        state.newVersion = true
      } else {
        const current = await inFilesTerms(() => client.lookup(workspaceId, path, { signal }))
        state.precondition = current
          ? { kind: "baseVersion", versionId: current.currentVersion.id }
          : { kind: "mustNotExist" }
        state.newVersion = current !== null
      }
    } else {
      state.precondition = { kind: "mustNotExist" }
      state.newVersion = false
    }
  }
  const uploaded = await inFilesTerms(() =>
    uploadTeamFile({
      client,
      workspaceId,
      path,
      source: blobByteSource(blob),
      mediaType: input.mediaType || blob.type || mediaTypeForFileName(path),
      precondition: state.precondition!,
      ...(state.sha256 ? { sha256: state.sha256 } : {}),
      ...(state.uploadId ? { existingUploadId: state.uploadId } : {}),
      reuseCommitted: true,
      abortOnCancel: true,
      signal,
      onReserved: (view) => {
        state.uploadId = view.upload.id
        state.sha256 = view.upload.sha256
      },
      onProgress: (progress: TeamFileUploadProgress) => {
        input.onPhase?.(progress.phase)
        if (progress.phase === "sending" || progress.phase === "hashing") {
          input.onProgress?.({ loadedBytes: progress.done, totalBytes: progress.total })
        }
      },
    })
  )
  state.uploadId = uploaded.uploadId
  state.sha256 = uploaded.sha256
  return {
    path,
    versionId: uploaded.committed.version.id,
    newVersion: state.newVersion === true,
  }
}
