/**
 * The Files page's operations on one team files workspace (ADR-0262): the
 * `team` implementation of `FilesOps`, over the route client and the
 * resumable, verified transfers of `upload.ts` and `download.ts`.
 *
 * - Every write names what it read: an upload builds on the current version
 *   (or requires the path to stay empty), a rename, move or trash names the
 *   entry's revision. A change made elsewhere in between is a conflict the
 *   page reports, never something silently overwritten.
 * - A folder is a path prefix. A folder made here exists only on the page
 *   (`pending`) until a file is put in it; renaming or deleting one that holds
 *   nothing never reaches the server.
 * - A change is made in the workspace its item is in, which a match from
 *   another one or *Shared with me* names for itself, and is refused here
 *   when that item does not take it.
 * - What the first version does not offer (favorites, tags, collections,
 *   folder colors, duplicate, share links) is held back in `capabilities`
 *   and refused here with the same reason.
 * - "Use in chat" stages the file's current version as a team file of the
 *   conversation's next message: the Host that runs the turn fetches
 *   that version into the working folder before the agent starts.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import {
  heldBackOf,
  relocateHeldBack,
  FilesBackendError,
  FilesBatchError,
  FilesUploadSkippedError,
  type FilesBatchItemFailure,
  type FilesCapabilities,
  type FilesFolderMeta,
  type FilesHeldBack,
  type FilesOps,
  type FilesTarget,
  type FilesTrashedFolder,
} from "@/lib/files-library/ops"
import { parseTeamFolderId, teamFolderId, teamParentPath } from "@/lib/files-library/team-section"
import type { FilesEntry } from "@/lib/files-library/types"
import { resolveUseInChatTarget } from "@/lib/files-library/use-in-chat"
import { mediaTypeForFileName } from "@/lib/utils/media-type"
import { blobByteSink } from "./native-download"
import { useComposerTeamInputsStore } from "@/stores/chat/composer-team-inputs-store"
import type { TeamFilePrecondition, TeamFileRunInput } from "@/types/team-files"

import type { TeamFilesClient } from "./client"
import { downloadTeamFile, TeamFileIntegrityError } from "./download"
import { isTeamFilesError } from "./errors"
import {
  inFilesTerms,
  sortVersionsNewestFirst,
  teamFilesErrorCode,
  teamVersionToFilesVersion,
} from "./files-entries"
import { joinTeamPath, normalizeTeamPath, teamPathName } from "./location"
import { streamDownloadTeamFile, type NativeDownloadDeps } from "./native-download"
import { freeTeamPath, teamSavePath } from "./save"
import { blobByteSource, TeamFileSourceChangedError, uploadTeamFile } from "./upload"

/** Folders made on the page that hold nothing yet (see the header). */
export interface TeamPendingFolders {
  has(folderId: string): boolean
  add(folderId: string): void
  remove(folderId: string): void
  /** Cascade rename/move to nested pending subfolders. */
  renamePrefix?(fromPath: string, toPath: string): void
  /** A file landed at or under this path: its pending folders are real now. */
  settle(path: string): void
}

export interface TeamFilesOpsDeps {
  /** Null until the person's collaboration session resolves (or when there is none): every call refuses. */
  client: TeamFilesClient | null
  workspaceId: string
  /** The workspace's name: the folder a message's team file lands under. */
  workspaceName: string
  capabilities: FilesCapabilities
  /** What one item takes (`teamTargetCapabilities`); what the place does when absent. */
  capabilitiesOf?: (target: FilesTarget) => FilesCapabilities
  pending: TeamPendingFolders
  /** Workspace sequence observed when listing the current view, used as `baseSeq` for folder ops. */
  getFolderSnapshotSeq?: () => number | undefined
  /** Persistent folder metadata for a team folder id, enabling ID + revision operations. */
  getFolderMeta?: (folderId: string) => FilesFolderMeta | undefined
  /** Read the place again after a change. */
  onChanged: () => void
  /** The conversation "Use in chat" stages into; defaults to the active one or a new one. */
  resolveChatTarget?: (newTitle: string) => Promise<{ session: Pick<ChatSession, "id"> }>
  /** Stage team files for a conversation's next message; returns how many did not fit. */
  stageInChat?: (sessionId: string, inputs: TeamFileRunInput[]) => number
  /** Override native/web streaming download runtime hooks (tests). */
  downloadDeps?: NativeDownloadDeps
}

interface UploadTaskAttemptState {
  path?: string
  precondition?: TeamFilePrecondition
  sha256?: string
  uploadId?: string
}

/** A held-back action reached the ops anyway (the page draws it disabled). */
function heldBackError(capability: unknown): never {
  throw new FilesBackendError("team_files_held_back", { cause: capability })
}

function refuseHeldBack(heldBack: FilesHeldBack | null): void {
  if (heldBack) heldBackError(heldBack)
}

/** The team file behind an entry, or a refusal for anything else. */
function teamOf(entry: FilesEntry): NonNullable<FilesEntry["team"]> {
  if (!entry.team) throw new FilesBackendError("team_files_not_team")
  return entry.team
}

/** The folder path a team folder id names in this workspace. */
function folderPath(workspaceId: string, folderId: string | null | undefined): string {
  if (!folderId) return ""
  const folder = parseTeamFolderId(folderId)
  if (!folder || folder.workspaceId !== workspaceId) {
    throw new FilesBackendError("team_files_other_workspace")
  }
  return folder.path
}

/** A path from a name the person typed, refused (not repaired) when it is not a valid segment. */
const childPath = teamSavePath

/** Integrity and changed-source failures have their own wording. */
async function transfer<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (error) {
    if (error instanceof TeamFileIntegrityError) {
      throw new FilesBackendError("team_files_integrity", { cause: error })
    }
    if (error instanceof TeamFileSourceChangedError) {
      throw new FilesBackendError("team_files_source_changed", { cause: error })
    }
    throw error
  }
}

export function createTeamFilesOps(deps: TeamFilesOpsDeps): FilesOps {
  const { workspaceId, capabilities, pending } = deps
  const api = (): TeamFilesClient => {
    if (!deps.client) throw new FilesBackendError("team_files_signed_out")
    return deps.client
  }
  const capabilitiesOf = deps.capabilitiesOf ?? (() => capabilities)
  const allowWrite = (target: FilesTarget) =>
    refuseHeldBack(heldBackOf(capabilitiesOf(target).write))
  const allowRelocate = (target: FilesTarget) =>
    refuseHeldBack(relocateHeldBack(capabilitiesOf(target)))
  const allowDeleteForever = (target: FilesTarget) =>
    refuseHeldBack(heldBackOf(capabilitiesOf(target).deleteForever))

  /** The folder a call adds to: the workspace's own root when it names none. */
  const inFolder = (folderId: string | null | undefined): FilesTarget => ({
    folderId: folderId || teamFolderId(workspaceId, ""),
  })
  /** Why a path that is not there yet is held back in a folder that takes changes. */
  const createHeldBackIn = (folder: FilesTarget): FilesHeldBack | null => {
    allowWrite(folder)
    return heldBackOf(capabilitiesOf(folder).createFiles)
  }
  const refuseNewPath = (heldBack: FilesHeldBack | null) => {
    // Told apart so the refusal can say an update still works.
    if (heldBack) throw new FilesBackendError("team_files_existing_only", { cause: heldBack })
  }

  const download = async (
    entry: FilesEntry,
    version: { id: string; byteLength: number; sha256: string; mediaType: string },
    options: {
      signal?: AbortSignal
      onProgress?: (progress: { loadedBytes: number; totalBytes: number }) => void
    } = {}
  ) => {
    // Enforce the page transfer ceiling for both current and historical
    // versions before issuing any network request.
    if (
      capabilities.maxTransferBytes !== undefined &&
      version.byteLength > capabilities.maxTransferBytes
    ) {
      throw new FilesBackendError("team_files_page_too_large")
    }
    const team = teamOf(entry)
    const sink = blobByteSink()
    await inFilesTerms(() =>
      transfer(() =>
        downloadTeamFile({
          client: api(),
          workspaceId: team.workspaceId,
          entryId: team.entryId,
          version,
          sink,
          ...(options.signal ? { signal: options.signal } : {}),
          onProgress: (done, total) =>
            options.onProgress?.({ loadedBytes: done, totalBytes: total }),
        })
      )
    )
    return { blob: sink.blob(version.mediaType), filename: entry.title || teamPathName(team.path) }
  }

  const moveEntry = async (entry: FilesEntry, path: string) => {
    const team = teamOf(entry)
    if (path === team.path) return
    await inFilesTerms(() =>
      api().move(team.workspaceId, team.entryId, path, { baseRevision: team.revision })
    )
    pending.settle(path)
  }

  /**
   * Run a multi-item operation over every entry so one failure does not leave
   * earlier successes hidden or skip the remaining items. Always triggers
   * `deps.onChanged()` when anything ran, and surfaces partial results via
   * `FilesBatchError`.
   */
  const runBatch = async (
    entries: readonly FilesEntry[],
    step: (entry: FilesEntry) => Promise<void>
  ): Promise<void> => {
    const succeeded: FilesEntry[] = []
    const failed: FilesBatchItemFailure[] = []
    try {
      for (const entry of entries) {
        try {
          await step(entry)
          succeeded.push(entry)
        } catch (error) {
          failed.push({ entry, code: teamFilesErrorCode(error), error })
        }
      }
    } finally {
      if (succeeded.length > 0 || entries.length === 0) {
        deps.onChanged()
      }
    }
    if (failed.length === 0) return
    if (entries.length === 1) throw failed[0]!.error
    throw new FilesBatchError(failed[0]!.code, succeeded, failed, { cause: failed[0]!.error })
  }

  return {
    mode: "team",
    capabilities,

    setFavorite: async () => heldBackError(capabilities.organize),
    setTags: async () => heldBackError(capabilities.organize),
    saveCollection: async () => heldBackError(capabilities.organize),
    deleteCollection: async () => heldBackError(capabilities.organize),
    setFolderStyle: async () => heldBackError(capabilities.organize),
    duplicate: async () => heldBackError(capabilities.duplicate),
    useInChat: async (entry, newTitle) => {
      if (capabilities.useInChat !== undefined && capabilities.useInChat !== true) {
        heldBackError(capabilities.useInChat)
      }
      const team = teamOf(entry)
      const input: TeamFileRunInput = {
        workspaceId: team.workspaceId,
        workspaceName:
          team.sharedGrant?.workspaceName ??
          ((team.workspaceId === workspaceId && deps.workspaceName) || team.workspaceId),
        entryId: team.entryId,
        versionId: team.version.id,
        path: team.path,
        byteLength: team.version.byteLength,
        sha256: team.version.sha256,
        mediaType: team.version.mediaType,
      }
      const { session } = await (deps.resolveChatTarget ?? resolveUseInChatTarget)(newTitle)
      const stage =
        deps.stageInChat ??
        ((sessionId: string, inputs: TeamFileRunInput[]) =>
          useComposerTeamInputsStore.getState().add(sessionId, inputs))
      if (stage(session.id, [input]) > 0) throw new FilesBackendError("team_files_inputs_full")
      return { sessionId: session.id, how: "attached" }
    },

    moveToFolder: async (entries, folderId) => {
      const target = folderPath(workspaceId, folderId)
      allowWrite(inFolder(folderId))
      await runBatch(entries, async (entry) => {
        // A path names a place in one workspace: it means another one elsewhere.
        if (teamOf(entry).workspaceId !== workspaceId) {
          throw new FilesBackendError("team_files_other_workspace")
        }
        allowRelocate({ entries: [entry] })
        await moveEntry(entry, normalizeTeamPath(joinTeamPath(target, entry.title)))
      })
    },

    rename: async (entry, name) => {
      allowRelocate({ entries: [entry] })
      await moveEntry(entry, childPath(teamParentPath(teamOf(entry).path), name))
      deps.onChanged()
    },

    trash: async (entries) => {
      await runBatch(entries, async (entry) => {
        const team = teamOf(entry)
        allowWrite({ entries: [entry] })
        await inFilesTerms(() =>
          api().trash(team.workspaceId, team.entryId, { baseRevision: team.revision })
        )
      })
    },

    restore: async (entries) => {
      await runBatch(entries, async (entry) => {
        const team = teamOf(entry)
        allowWrite({ entries: [entry] })
        await inFilesTerms(() => api().restore(team.workspaceId, team.entryId))
      })
    },

    purge: async (entries) => {
      await runBatch(entries, async (entry) => {
        const team = teamOf(entry)
        allowDeleteForever({ entries: [entry] })
        // Bind permanent deletion to the revision observed in the Trash view.
        await inFilesTerms(() =>
          api().purge(team.workspaceId, team.entryId, { baseRevision: team.revision })
        )
      })
      // Nothing stays behind at a source: the server keeps no other copy.
      return { retired: 0 }
    },

    emptyTrash: async () => {
      refuseHeldBack(heldBackOf(capabilities.deleteForever))
      try {
        return await inFilesTerms(() => api().emptyTrash(workspaceId))
      } finally {
        deps.onChanged()
      }
    },

    // The server keeps no "last opened"; recency is the last change.
    touch: async () => undefined,

    upload: async (file, options) => {
      const createHeldBack = createHeldBackIn(inFolder(options.folderId))
      const client = api()
      const state = (options.attemptState ?? {}) as UploadTaskAttemptState
      if (!state.path) {
        const folder = folderPath(workspaceId, options.folderId ?? teamFolderId(workspaceId, ""))
        state.path = childPath(folder, file.name || "file")
      }
      if (!state.precondition) {
        if (options.onConflict) {
          // Reserve with mustNotExist so any collision pauses and prompts the
          // user consistently with SaveToTeamFilesDialog before publishing.
          state.precondition = { kind: "mustNotExist" }
        } else {
          // Resolve the base version once per upload task so retries never
          // adopt a teammate's newer version as their new base.
          const current = await inFilesTerms(() =>
            client.lookup(
              workspaceId,
              state.path!,
              options.signal ? { signal: options.signal } : {}
            )
          )
          state.precondition = current
            ? { kind: "baseVersion", versionId: current.currentVersion.id }
            : { kind: "mustNotExist" }
        }
      }
      // Asked before a byte is hashed: the server refuses the reservation of a
      // new path here, and a teammate's existing file still takes a version.
      if (createHeldBack && state.precondition.kind === "mustNotExist") {
        const current = await inFilesTerms(() =>
          client.lookup(workspaceId, state.path!, options.signal ? { signal: options.signal } : {})
        )
        if (!current) refuseNewPath(createHeldBack)
      }
      options.onProgress?.({ uploadedBytes: 0, totalBytes: file.size })

      for (let attempt = 0; attempt < 4; attempt++) {
        const currentPath: string = state.path!
        try {
          const uploaded = await transfer(() =>
            uploadTeamFile({
              client,
              workspaceId,
              path: currentPath,
              source: blobByteSource(file),
              mediaType: file.type || mediaTypeForFileName(file.name),
              precondition: state.precondition!,
              ...(state.sha256 ? { sha256: state.sha256 } : {}),
              ...(state.uploadId ? { existingUploadId: state.uploadId } : {}),
              reuseCommitted: true,
              abortOnCancel: true,
              ...(options.signal ? { signal: options.signal } : {}),
              onReserved: (view) => {
                state.uploadId = view.upload.id
                state.sha256 = view.upload.sha256
              },
              onProgress: (progress) => {
                options.onPhase?.(progress.phase)
                if (progress.phase === "sending" || progress.phase === "hashing") {
                  options.onProgress?.({ uploadedBytes: progress.done, totalBytes: progress.total })
                }
              },
            })
          )
          state.uploadId = uploaded.uploadId
          state.sha256 = uploaded.sha256
          pending.settle(currentPath)
          deps.onChanged()
          return
        } catch (error) {
          if (
            options.onConflict &&
            isTeamFilesError(error) &&
            error.kind === "conflict" &&
            error.reason === "exists" &&
            attempt < 3
          ) {
            // Reservation was refused before allocating an uploadId; resolve conflict.
            delete state.uploadId
            const choice = await options.onConflict({
              name: teamPathName(currentPath),
              path: currentPath,
              ...(createHeldBack ? { keepBothHeldBack: createHeldBack } : {}),
              ...(error.current
                ? {
                    existingVersionId: error.current.currentVersion.id,
                    existingByteSize: error.current.currentVersion.byteLength,
                    existingUpdatedAt: error.current.updatedAt,
                  }
                : {}),
            })
            if (choice === "skip") {
              throw new FilesUploadSkippedError(currentPath)
            }
            if (choice === "new-version") {
              state.precondition = error.current
                ? { kind: "baseVersion", versionId: error.current.currentVersion.id }
                : { kind: "force" }
              continue
            }
            refuseNewPath(createHeldBack)
            // "keep-both": pick the next free numbered sibling path (same helper as SaveToTeamFilesDialog).
            state.path = await inFilesTerms(() => freeTeamPath(client, workspaceId, currentPath))
            state.precondition = { kind: "mustNotExist" }
            continue
          }
          if (error instanceof DOMException && error.name === "AbortError") throw error
          if (error instanceof FilesBackendError || error instanceof FilesUploadSkippedError) {
            throw error
          }
          throw new FilesBackendError(teamFilesErrorCode(error), { cause: error })
        }
      }
    },

    payloadFor: (entry, options) => download(entry, teamOf(entry).version, options),

    artifactFor: async () => null,

    createFolder: async (name, parentId) => {
      refuseNewPath(createHeldBackIn(inFolder(parentId)))
      const path = childPath(folderPath(workspaceId, parentId), name)
      const created = await inFilesTerms(() => api().createFolder(workspaceId, { path }))
      const id = teamFolderId(workspaceId, created.path)
      pending.remove(id)
      deps.onChanged()
      return id
    },

    renameFolder: async (folderId, name) => {
      const from = folderPath(workspaceId, folderId)
      allowRelocate({ folderId })
      const to = childPath(teamParentPath(from), name)
      const meta = deps.getFolderMeta?.(folderId)
      if (meta?.serverId) {
        await inFilesTerms(() =>
          api().updateFolder(workspaceId, meta.serverId, { path: to, baseRevision: meta.revision })
        )
        pending.renamePrefix?.(from, to)
      } else if (pending.has(folderId)) {
        if (pending.renamePrefix) pending.renamePrefix(from, to)
        else {
          pending.remove(folderId)
          pending.add(teamFolderId(workspaceId, to))
        }
      } else {
        const baseSeq = deps.getFolderSnapshotSeq?.()
        await inFilesTerms(() =>
          api().moveFolder(workspaceId, from, to, baseSeq !== undefined ? { baseSeq } : {})
        )
        pending.renamePrefix?.(from, to)
      }
      deps.onChanged()
    },

    moveFolder: async (folderId, parentId) => {
      const from = folderPath(workspaceId, folderId)
      const to = normalizeTeamPath(
        joinTeamPath(folderPath(workspaceId, parentId), teamPathName(from))
      )
      if (to === from) return
      allowRelocate({ folderId })
      allowWrite(inFolder(parentId))
      const meta = deps.getFolderMeta?.(folderId)
      if (meta?.serverId) {
        await inFilesTerms(() =>
          api().updateFolder(workspaceId, meta.serverId, { path: to, baseRevision: meta.revision })
        )
        pending.renamePrefix?.(from, to)
      } else if (pending.has(folderId)) {
        if (pending.renamePrefix) pending.renamePrefix(from, to)
        else {
          pending.remove(folderId)
          pending.add(teamFolderId(workspaceId, to))
        }
      } else {
        const baseSeq = deps.getFolderSnapshotSeq?.()
        await inFilesTerms(() =>
          api().moveFolder(workspaceId, from, to, baseSeq !== undefined ? { baseSeq } : {})
        )
        pending.renamePrefix?.(from, to)
      }
      deps.onChanged()
    },

    // A team folder's files go to the Trash with it, whatever the mode asks:
    // there is no "parent folder" to move them up into (`files-delete-folder-dialog`).
    deleteFolder: async (folderId) => {
      const path = folderPath(workspaceId, folderId)
      allowWrite({ folderId })
      const meta = deps.getFolderMeta?.(folderId)
      const baseSeq = deps.getFolderSnapshotSeq?.()
      if (meta?.serverId) {
        await inFilesTerms(() =>
          api().trashFolderById(workspaceId, meta.serverId, {
            baseRevision: meta.revision,
            ...(baseSeq !== undefined ? { baseSeq } : {}),
          })
        )
        pending.remove(folderId)
      } else if (pending.has(folderId)) {
        pending.remove(folderId)
      } else {
        await inFilesTerms(() =>
          api().trashFolder(workspaceId, path, baseSeq !== undefined ? { baseSeq } : {})
        )
        pending.remove(folderId)
      }
      deps.onChanged()
    },

    restoreFolder: async (folder: FilesTrashedFolder) => {
      allowWrite({ trashedFolder: folder })
      const restored = await inFilesTerms(() =>
        api().restoreFolder(workspaceId, folder.id, { baseRevision: folder.revision })
      )
      deps.onChanged()
      return { restoredEntries: restored.restoredEntries }
    },

    purgeFolder: async (folder: FilesTrashedFolder) => {
      allowDeleteForever({ trashedFolder: folder })
      const purged = await inFilesTerms(() =>
        api().purgeFolder(workspaceId, folder.id, { baseRevision: folder.revision })
      )
      deps.onChanged()
      return { purgedEntries: purged.purgedEntries }
    },

    listVersions: async (entry) => {
      const team = teamOf(entry)
      const versions = await inFilesTerms(() => api().versions(team.workspaceId, team.entryId))
      return sortVersionsNewestFirst(versions.map(teamVersionToFilesVersion))
    },

    downloadVersion: (entry, version, options) => download(entry, version, options),

    downloadToDevice: async (entry, options = {}) => {
      const team = teamOf(entry)
      const version = options.version ?? team.version
      const filename = entry.title || teamPathName(team.path)
      return inFilesTerms(() =>
        transfer(() =>
          streamDownloadTeamFile({
            client: api(),
            workspaceId: team.workspaceId,
            entryId: team.entryId,
            version,
            filename,
            ...(options.saveAs ? { saveAs: true } : {}),
            ...(capabilities.maxTransferBytes !== undefined
              ? { maxBlobBytes: capabilities.maxTransferBytes }
              : {}),
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.onProgress ? { onProgress: options.onProgress } : {}),
            ...(deps.downloadDeps ? { deps: deps.downloadDeps } : {}),
          })
        )
      )
    },

    promoteVersion: async (entry, version) => {
      const team = teamOf(entry)
      allowWrite({ entries: [entry] })
      await inFilesTerms(() =>
        api().promote(team.workspaceId, team.entryId, version.id, {
          baseVersionId: team.version.id,
        })
      )
      deps.onChanged()
    },
  }
}
