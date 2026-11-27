/**
 * The Files page's operations on one team files workspace (ADR-0262 S5): the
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
 * - What the first version does not offer (favorites, tags, collections,
 *   folder colors, duplicate, share links) is held back in `capabilities`
 *   and refused here with the same reason.
 * - "Use in chat" stages the file's current version as a team file of the
 *   conversation's next message (S6): the Host that runs the turn fetches
 *   that version into the working folder before the agent starts.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import { FilesBackendError, type FilesCapabilities, type FilesOps } from "@/lib/files-library/ops"
import { parseTeamFolderId, teamFolderId, teamParentPath } from "@/lib/files-library/team-section"
import type { FilesEntry } from "@/lib/files-library/types"
import { resolveUseInChatTarget } from "@/lib/files-library/use-in-chat"
import { mediaTypeForFileName } from "@/lib/utils/media-type"
import { useComposerTeamInputsStore } from "@/stores/chat/composer-team-inputs-store"
import type { TeamFileRunInput } from "@/types/team-files"

import type { TeamFilesClient } from "./client"
import { downloadTeamFile, TeamFileIntegrityError, type TeamFileByteSink } from "./download"
import { inFilesTerms, sortVersionsNewestFirst, teamVersionToFilesVersion } from "./files-entries"
import { joinTeamPath, normalizeTeamPath, teamPathName } from "./location"
import { teamSavePath } from "./save"
import { blobByteSource, TeamFileSourceChangedError, uploadTeamFile } from "./upload"

/** Folders made on the page that hold nothing yet (see the header). */
export interface TeamPendingFolders {
  has(folderId: string): boolean
  add(folderId: string): void
  remove(folderId: string): void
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
  pending: TeamPendingFolders
  /** Read the place again after a change. */
  onChanged: () => void
  /** The conversation "Use in chat" stages into; defaults to the active one or a new one. */
  resolveChatTarget?: (newTitle: string) => Promise<{ session: Pick<ChatSession, "id"> }>
  /** Stage team files for a conversation's next message; returns how many did not fit. */
  stageInChat?: (sessionId: string, inputs: TeamFileRunInput[]) => number
}

/** Collects a download into a `Blob` without copying it twice. */
function blobByteSink(): TeamFileByteSink & { blob(type: string): Blob } {
  let chunks: Uint8Array[] = []
  return {
    held: async () => chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
    async *readHeld() {
      yield* chunks
    },
    append: async (chunk) => {
      chunks.push(chunk)
    },
    reset: async () => {
      chunks = []
    },
    blob: (type) => new Blob(chunks as BlobPart[], { type }),
  }
}

/** A held-back action reached the ops anyway (the page draws it disabled). */
function heldBackError(capability: unknown): never {
  throw new FilesBackendError("team_files_held_back", { cause: capability })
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
  const write = () => {
    if (capabilities.write !== undefined && capabilities.write !== true) {
      heldBackError(capabilities.write)
    }
  }

  const download = async (
    entry: FilesEntry,
    version: { id: string; byteLength: number; sha256: string; mediaType: string },
    options: {
      signal?: AbortSignal
      onProgress?: (progress: { loadedBytes: number; totalBytes: number }) => void
    } = {}
  ) => {
    const team = teamOf(entry)
    const sink = blobByteSink()
    await inFilesTerms(() =>
      transfer(() =>
        downloadTeamFile({
          client: api(),
          workspaceId,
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
      api().move(workspaceId, team.entryId, path, { baseRevision: team.revision })
    )
    pending.settle(path)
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
        workspaceId,
        workspaceName: deps.workspaceName,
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
      write()
      const target = folderPath(workspaceId, folderId)
      for (const entry of entries) {
        await moveEntry(entry, normalizeTeamPath(joinTeamPath(target, entry.title)))
      }
      deps.onChanged()
    },

    rename: async (entry, name) => {
      write()
      await moveEntry(entry, childPath(teamParentPath(teamOf(entry).path), name))
      deps.onChanged()
    },

    trash: async (entries) => {
      write()
      for (const entry of entries) {
        const team = teamOf(entry)
        await inFilesTerms(() =>
          api().trash(workspaceId, team.entryId, { baseRevision: team.revision })
        )
      }
      deps.onChanged()
    },

    restore: async (entries) => {
      write()
      for (const entry of entries) {
        const team = teamOf(entry)
        await inFilesTerms(() => api().restore(workspaceId, team.entryId))
      }
      deps.onChanged()
    },

    purge: async (entries) => {
      if (capabilities.deleteForever !== undefined && capabilities.deleteForever !== true) {
        heldBackError(capabilities.deleteForever)
      }
      for (const entry of entries) {
        const team = teamOf(entry)
        await inFilesTerms(() => api().purge(workspaceId, team.entryId))
      }
      deps.onChanged()
      // Nothing stays behind at a source: the server keeps no other copy.
      return { retired: 0 }
    },

    // The server keeps no "last opened"; recency is the last change.
    touch: async () => undefined,

    upload: async (file, options) => {
      write()
      const folder = folderPath(workspaceId, options.folderId ?? teamFolderId(workspaceId, ""))
      const path = childPath(folder, file.name || "file")
      const client = api()
      const current = await inFilesTerms(() => client.lookup(workspaceId, path))
      options.onProgress?.({ uploadedBytes: 0, totalBytes: file.size })
      await inFilesTerms(() =>
        transfer(() =>
          uploadTeamFile({
            client,
            workspaceId,
            path,
            source: blobByteSource(file),
            mediaType: file.type || mediaTypeForFileName(file.name),
            // On top of what is there now, as the CLI does; a change in between is a conflict.
            precondition: current
              ? { kind: "baseVersion", versionId: current.currentVersion.id }
              : { kind: "mustNotExist" },
            ...(options.signal ? { signal: options.signal } : {}),
            onProgress: (progress) => {
              if (progress.phase === "sending") {
                options.onProgress?.({ uploadedBytes: progress.done, totalBytes: progress.total })
              }
            },
          })
        )
      )
      pending.settle(path)
      deps.onChanged()
    },

    payloadFor: (entry, options) => download(entry, teamOf(entry).version, options),

    artifactFor: async () => null,

    createFolder: async (name, parentId) => {
      write()
      const path = childPath(folderPath(workspaceId, parentId), name)
      const id = teamFolderId(workspaceId, path)
      pending.add(id)
      deps.onChanged()
      return id
    },

    renameFolder: async (folderId, name) => {
      write()
      const from = folderPath(workspaceId, folderId)
      const to = childPath(teamParentPath(from), name)
      if (pending.has(folderId)) {
        pending.remove(folderId)
        pending.add(teamFolderId(workspaceId, to))
      } else {
        await inFilesTerms(() => api().moveFolder(workspaceId, from, to))
      }
      deps.onChanged()
    },

    moveFolder: async (folderId, parentId) => {
      write()
      const from = folderPath(workspaceId, folderId)
      const to = normalizeTeamPath(
        joinTeamPath(folderPath(workspaceId, parentId), teamPathName(from))
      )
      if (to === from) return
      if (pending.has(folderId)) {
        pending.remove(folderId)
        pending.add(teamFolderId(workspaceId, to))
      } else {
        await inFilesTerms(() => api().moveFolder(workspaceId, from, to))
      }
      deps.onChanged()
    },

    // A team folder's files go to the Trash with it, whatever the mode asks:
    // there is no "parent folder" to move them up into (`files-delete-folder-dialog`).
    deleteFolder: async (folderId) => {
      write()
      const path = folderPath(workspaceId, folderId)
      if (pending.has(folderId)) {
        pending.remove(folderId)
      } else {
        await inFilesTerms(() => api().trashFolder(workspaceId, path))
      }
      deps.onChanged()
    },

    listVersions: async (entry) => {
      const team = teamOf(entry)
      const versions = await inFilesTerms(() => api().versions(workspaceId, team.entryId))
      return sortVersionsNewestFirst(versions.map(teamVersionToFilesVersion))
    },

    downloadVersion: (entry, version, options) => download(entry, version, options),

    promoteVersion: async (entry, version) => {
      write()
      const team = teamOf(entry)
      await inFilesTerms(() =>
        api().promote(workspaceId, team.entryId, version.id, { baseVersionId: team.version.id })
      )
      deps.onChanged()
    },
  }
}
