/**
 * What the Files page does to a library, apart from how it says so
 * (ADR-0223). Three implementations, one interface:
 *
 *  - **local** — this device's own database: the writers in
 *    `lib/db/files-library-*` and `lib/files-library/*`, exactly what the page
 *    always ran.
 *  - **remote** (`remote/remote-ops.ts`) — a paired device managing the host's
 *    library over `files_library_*` RPC commands.
 *  - **team** — one folder of a team files workspace on the collaboration
 *    server, mounted by the team files module for a team place (ADR-0262).
 *
 * The page's actions (`hooks/files-library/use-files-actions.ts`) sequence
 * these and speak to the user; neither of them knows which library it is.
 * `capabilities` says what the library can do here, so the page offers only
 * that, and labels what it holds back.
 */

import type {
  LibraryFolderColor,
  LibraryFolderIcon,
  LibrarySmartCollection,
  LibrarySmartCollectionQuery,
} from "@/lib/db/files-library-types"
import {
  restoreLibraryItems,
  setLibraryItemsFavorite,
  setLibraryItemsFolder,
  setLibraryItemsTags,
  touchLibraryItemOpened,
  trashLibraryItems,
} from "@/lib/db/files-library-items"
import {
  createLibraryFolder,
  deleteLibraryCollection,
  deleteLibraryFolder,
  moveLibraryFolder,
  renameLibraryFolder,
  saveLibraryCollection,
  setLibraryFolderStyle,
  type DeleteLibraryFolderMode,
} from "@/lib/db/files-library-folders"
import { libraryItemKey } from "@/lib/db/files-library-types"
import { revokeShareLink } from "@/lib/share/client"
import type { Artifact } from "@cognia/plugin-contract/types/artifact/artifact"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { resolveFilesEntryAccess, type FilesEntryAccess } from "./access"
import { downloadPayloadFor, type FilesDownloadPayload } from "./download"
import { duplicateFilesEntry, type FilesDuplicateOptions } from "./duplicate"
import { renameFilesEntry } from "./rename"
import { purgeTrashedItems } from "./trash"
import { entrySource, type FilesAccess, type FilesEntry } from "./types"
import { uploadFileToLibrary } from "./upload"
import { hasLocalWorkspaceFiles } from "./workspace-files-io"
import {
  attachEntryToSession,
  mentionCandidateFor,
  resolveUseInChatTarget,
  stageEntryMention,
} from "./use-in-chat"

/**
 * Something the library cannot do here, intentionally held back: the reason is
 * typed here, the UI labels the entry point with it, and a test pins both.
 * A paired device holds back what needs the desktop's editors; a device with
 * no workspace of its own holds back workspace files.
 */
export interface FilesHeldBack {
  reason: string
  /**
   * Where the user can do it instead: the desktop app, or nowhere yet (a
   * first version that does not offer it; the label says so).
   */
  remedy: "desktop" | "none"
}

/**
 * A backend's refusal in the page's terms: `code` names a `files.errors.*`
 * message. A mounted backend (team files) throws it so the page's actions
 * say why without knowing which backend failed.
 */
export class FilesBackendError extends Error {
  readonly code: string
  constructor(code: string, options?: { cause?: unknown }) {
    super(code, options)
    this.name = "FilesBackendError"
    this.code = code
  }
}

export interface FilesBatchItemFailure {
  entry: FilesEntry
  code: string
  error: unknown
}

/**
 * Outcome of a multi-item operation that partially succeeded: names both
 * what changed on the backend (so the UI refreshes and offers Undo) and every
 * item that failed (so the UI offers Retry).
 */
export class FilesBatchError extends FilesBackendError {
  readonly succeeded: readonly FilesEntry[]
  readonly failed: readonly FilesBatchItemFailure[]
  constructor(
    code: string,
    succeeded: readonly FilesEntry[],
    failed: readonly FilesBatchItemFailure[],
    options?: { cause?: unknown }
  ) {
    super(code, options)
    this.name = "FilesBatchError"
    this.succeeded = succeeded
    this.failed = failed
  }
}

export interface FilesUploadConflict {
  name: string
  path: string
  existingVersionId?: string
  existingByteSize?: number
  existingUpdatedAt?: number
  /** Why "keep both" is not offered: it adds a path. */
  keepBothHeldBack?: FilesHeldBack
}

export type FilesUploadConflictResolution = "new-version" | "keep-both" | "skip"

/** Sentinel thrown when a user chooses Skip in an upload conflict prompt. */
export class FilesUploadSkippedError extends Error {
  constructor(readonly path: string) {
    super(`upload skipped: ${path}`)
    this.name = "FilesUploadSkippedError"
  }
}

/** Persistent folder metadata attached to a `LibraryFolder` row. */
export interface FilesFolderMeta {
  serverId: string
  path: string
  revision: number
  /**
   * The library's change number when it was listed: what was put into the
   * folder after that is not part of what the person saw.
   */
  listedSeq?: number
  restricted: boolean
  canAccess: boolean
  /** What this person may do in it, when the server said. */
  access?: FilesAccess
}

/**
 * The folder an action was chosen on, taken when it was chosen. A shared
 * library's folder `id` names a path, and another folder can be at that path by
 * the time the action runs: `seen` says which folder it was, and its state.
 */
export interface FilesFolderRef {
  id: string
  name: string
  /** Absent in a library whose folder ids are the folders' own. */
  seen?: FilesFolderMeta
}

/** A trashed persistent folder listed in Trash for whole-folder restore/purge. */
export interface FilesTrashedFolder {
  id: string
  name: string
  path: string
  trashedAt: number
  /** Who put it there, when that is known. */
  trashedBy?: string
  revision: number
  /** What goes with it when it is restored or deleted: the files and folders in it. */
  contents?: { files: number; folders: number }
  restricted?: boolean
  access?: FilesAccess
}

/** What a place's whole Trash holds at one moment, however much of it is loaded. */
export interface FilesTrashSummary {
  /** Every trashed file, the pinned ones included. */
  files: number
  folders: number
  /** Trashed files that stay when it is emptied: a run still uses them. */
  pinned: number
  /** When it was counted. */
  asOf: number
}

/** Something in a library that an action is about. */
export type FilesTarget =
  { entries: readonly FilesEntry[] } | { folderId: string } | { trashedFolder: FilesTrashedFolder }

/**
 * What the library can do with `target`. A library whose items are not all
 * open to the same changes answers for each; any other answers for all alike.
 */
export function capabilitiesFor(
  ops: Pick<FilesOps, "capabilities" | "capabilitiesOf">,
  target: FilesTarget
): FilesCapabilities {
  return ops.capabilitiesOf?.(target) ?? ops.capabilities
}

/** Why something can be neither renamed nor moved, or null when it can. */
export function relocateHeldBack(
  capabilities: Pick<FilesCapabilities, "write" | "relocate">
): FilesHeldBack | null {
  return heldBackOf(capabilities.relocate ?? capabilities.write)
}

/** The held-back reason of a capability, or null when the library can. */
export function heldBackOf(capability: true | FilesHeldBack | undefined): FilesHeldBack | null {
  return capability === undefined || capability === true ? null : capability
}

export interface FilesCapabilities {
  /**
   * New canvas documents, documents from a template, Save as template and
   * the template strip. Held back where canvas documents cannot be edited.
   */
  createDocuments: true | FilesHeldBack
  /** "Share…" as a file link. */
  share: true | FilesHeldBack
  /**
   * What "Open" does: leave Files for the item's own surface, or preview it
   * in place (read-only) because that surface is not on this device.
   */
  open: "navigate" | "preview"
  /** Largest file one upload, download, preview or zip item may move; none = no ceiling. */
  maxTransferBytes?: number
  /**
   * Largest file the preview reads, when lower than `maxTransferBytes` (a team
   * file is downloaded up to its ceiling but previewed only when small).
   */
  maxPreviewBytes?: number
  /**
   * The Workspace files group (ADR-0223). Held back where no task-workspace
   * ledger or disk is in reach: a browser or a phone using its own library.
   * A paired device lists the host's.
   */
  workspaceFiles: true | FilesHeldBack
  /**
   * Changing what is there: uploads, new folders, rename, move, Trash and
   * restore. Absent: the library can. Held back on a phone reading team files,
   * and for a Viewer of a team workspace (ADR-0262).
   */
  write?: true | FilesHeldBack
  /**
   * Adding a path that is not there yet: a new file, a second copy, a folder.
   * Absent: whatever `write` says. Held back on its own where only existing
   * files take changes; an upload over one of them is still offered.
   */
  createFiles?: true | FilesHeldBack
  /**
   * Renaming and moving, which change the folder an item is in as well as the
   * item. Absent: whatever `write` says.
   */
  relocate?: true | FilesHeldBack
  /** Ending trashed items for good. Absent: the library can. A team workspace needs a Maintainer. */
  deleteForever?: true | FilesHeldBack
  /**
   * Favorites, tags, smart collections and folder colors and icons. Absent:
   * the library can. Team files hold them back in their first version.
   */
  organize?: true | FilesHeldBack
  /** "Duplicate". Absent: the library can. */
  duplicate?: true | FilesHeldBack
  /**
   * "Use in chat". Absent: the library can. Team files hold it back until the
   * agent tools read pinned versions (ADR-0262).
   */
  useInChat?: true | FilesHeldBack
  /** Direct "Save as…" streaming download to a user-chosen destination. */
  saveAs?: boolean
}

/** Result of streaming a file directly to the user's device. */
export type FilesSavedDownload =
  | {
      kind: "saved"
      filename: string
      savedPath?: string
      /** Reveals the saved file in the OS file manager when supported (Tauri desktop). */
      reveal?: () => Promise<void>
    }
  | { kind: "blob"; filename: string; blob: Blob }
  | { kind: "cancelled" }

/** One version of a file, newest first in a listing (team files, ADR-0262). */
export interface FilesVersion {
  id: string
  byteLength: number
  sha256: string
  mediaType: string
  createdAt: number
  /** Who uploaded it: a user's id, or null for one no longer known. */
  uploadedBy: string | null
  method: "person" | "agent" | "token"
  /** The older version this one restored ("Restore as new version"). */
  promotedFrom?: string
  current: boolean
  /** Runs holding the version; a pinned version is never cleaned up. */
  pinnedBy: number
}

/** Byte progress and cancellation for a read that can be long (a team download). */
export interface FilesTransferOptions {
  signal?: AbortSignal
  onProgress?: (progress: { loadedBytes: number; totalBytes: number }) => void
}

/** Why this device lists no workspace files of its own. */
export const FILES_WORKSPACE_FILES_HELD_BACK: FilesHeldBack = {
  reason: "no-fs-backend",
  remedy: "desktop",
}

export const LOCAL_FILES_CAPABILITIES: FilesCapabilities = {
  createDocuments: true,
  share: true,
  open: "navigate",
  workspaceFiles: true,
}

/** What this device's own library can do: workspace files need the desktop app. */
export function localFilesCapabilities(): FilesCapabilities {
  return hasLocalWorkspaceFiles()
    ? LOCAL_FILES_CAPABILITIES
    : { ...LOCAL_FILES_CAPABILITIES, workspaceFiles: FILES_WORKSPACE_FILES_HELD_BACK }
}

/** Where "Use in chat" put the item. */
export interface FilesUseInChatOutcome {
  sessionId: string
  how: "referenced" | "attached" | "bound"
}

export interface FilesDuplicateOutcome {
  kind: "canvas" | "upload"
  /** The copy's item key. */
  key: string
}

export interface FilesOps {
  mode: "local" | "remote" | "team"
  capabilities: FilesCapabilities
  /**
   * What can be done with one item, folder or selection, where that is not the
   * same for all of them (read through {@link capabilitiesFor}). A selection
   * holds an action back only when none of it takes the action; the rest is
   * refused item by item.
   */
  capabilitiesOf?(target: FilesTarget): FilesCapabilities
  setFavorite(entries: readonly FilesEntry[], favorite: boolean): Promise<void>
  setTags(entries: readonly FilesEntry[], tags: readonly string[]): Promise<void>
  moveToFolder(entries: readonly FilesEntry[], folderId: string | null): Promise<void>
  /** Resolves to the entries as the Trash now holds them: what Undo restores. */
  trash(entries: readonly FilesEntry[]): Promise<readonly FilesEntry[]>
  restore(entries: readonly FilesEntry[]): Promise<void>
  /** End trashed items for good (`lib/files-library/trash.ts`); `retired` stayed at their source. */
  purge(entries: readonly FilesEntry[]): Promise<{ retired: number }>
  /** Count the place's whole Trash, where the loaded entries are only part of it. */
  trashSummary?(options?: { signal?: AbortSignal }): Promise<FilesTrashSummary>
  /** Empty the Trash `summary` counted; what went there since stays. */
  emptyTrash?(
    summary: FilesTrashSummary
  ): Promise<{ purged: number; purgedFolders: number; skippedPinned: number }>
  /** Record that the item was opened (it then counts as recent). */
  touch(entry: FilesEntry): Promise<void>
  rename(entry: FilesEntry, name: string): Promise<void>
  duplicate(entry: FilesEntry, options: FilesDuplicateOptions): Promise<FilesDuplicateOutcome>
  upload(
    file: File,
    options: {
      projectId?: string
      folderId?: string
      signal?: AbortSignal
      onProgress?: (progress: { uploadedBytes: number; totalBytes: number }) => void
      onPhase?: (phase: "hashing" | "sending" | "committing") => void
      /** Task-scoped state preserved across retries of the same upload task. */
      attemptState?: Record<string, unknown>
      /** Ask the user how to resolve a same-path collision before publishing. */
      onConflict?: (conflict: FilesUploadConflict) => Promise<FilesUploadConflictResolution>
    }
  ): Promise<void>
  /**
   * The bytes "Download", the zip and the preview hand over; null when the
   * source is gone. A team library reads them over the network and honors
   * `options`; the others answer at once.
   */
  payloadFor(
    entry: FilesEntry,
    options?: FilesTransferOptions
  ): Promise<FilesDownloadPayload | null>
  /** An artifact to preview, or null when it is gone. */
  artifactFor(entry: FilesEntry): Promise<Artifact | null>
  /** Put the item into a conversation's next message (or bind it to the conversation). */
  useInChat(entry: FilesEntry, newTitle: string): Promise<FilesUseInChatOutcome>
  createFolder(name: string, parentId: string): Promise<string>
  renameFolder(folder: FilesFolderRef, name: string): Promise<void>
  moveFolder(folder: FilesFolderRef, parentId: string): Promise<void>
  setFolderStyle(
    folderId: string,
    style: { color?: LibraryFolderColor | null; icon?: LibraryFolderIcon | null }
  ): Promise<void>
  /** Resolves to the folder as the Trash holds it, or null where there is no way back. */
  deleteFolder(
    folder: FilesFolderRef,
    mode: DeleteLibraryFolderMode
  ): Promise<FilesTrashedFolder | null>
  /** Restore a trashed persistent folder and its trashed subtree. */
  restoreFolder?(folder: FilesTrashedFolder): Promise<{ restoredEntries: number }>
  /** Permanently delete a trashed persistent folder and its subtree. */
  purgeFolder?(folder: FilesTrashedFolder): Promise<{ purgedEntries: number }>
  saveCollection(draft: {
    id?: string
    name: string
    query: LibrarySmartCollectionQuery
  }): Promise<LibrarySmartCollection>
  deleteCollection(collectionId: string): Promise<void>
  /** Active snapshot share links and live FileSpace grants covering an entry. */
  accessFor?(entry: FilesEntry): Promise<FilesEntryAccess>
  /** Revoke a snapshot share link on the desktop owner. */
  revokeSharedLink?(code: string): Promise<void>
  /** Every version of a file, newest first (team files). */
  listVersions?(entry: FilesEntry): Promise<FilesVersion[]>
  /** One version's bytes, checked against its digest (team files). */
  downloadVersion?(
    entry: FilesEntry,
    version: FilesVersion,
    options?: FilesTransferOptions
  ): Promise<FilesDownloadPayload>
  /**
   * Stream a file (or one of its historical versions) directly to disk on
   * runtimes that support it (Tauri desktop / Web File System Access API),
   * falling back to a verified Blob elsewhere.
   */
  downloadToDevice?(
    entry: FilesEntry,
    options?: FilesTransferOptions & { saveAs?: boolean; version?: FilesVersion }
  ): Promise<FilesSavedDownload>
  /** Make an older version current again, as a new version (team files). */
  promoteVersion?(entry: FilesEntry, version: FilesVersion): Promise<void>
}

/** This device's own library. */
export function createLocalFilesOps(): FilesOps {
  return {
    mode: "local",
    capabilities: localFilesCapabilities(),
    setFavorite: (entries, favorite) =>
      setLibraryItemsFavorite(entries.map(entrySource), favorite).then(() => undefined),
    setTags: (entries, tags) =>
      setLibraryItemsTags(entries.map(entrySource), tags).then(() => undefined),
    moveToFolder: (entries, folderId) =>
      setLibraryItemsFolder(entries.map(entrySource), folderId).then(() => undefined),
    trash: async (entries) => {
      const rows = await trashLibraryItems(entries.map(entrySource))
      return entries.map((entry, index) => ({ ...entry, trashedAt: rows[index]!.trashedAt }))
    },
    restore: (entries) => restoreLibraryItems(entries).then(() => undefined),
    purge: async (entries) => {
      const outcome = await purgeTrashedItems(entries)
      return { retired: outcome.retired }
    },
    touch: (entry) => touchLibraryItemOpened(entrySource(entry)).then(() => undefined),
    rename: (entry, name) => renameFilesEntry(entry, name).then(() => undefined),
    duplicate: async (entry, options) => {
      const result = await duplicateFilesEntry(entry, options)
      return result.kind === "canvas"
        ? { kind: "canvas", key: libraryItemKey("canvas", result.id) }
        : { kind: "upload", key: result.key }
    },
    upload: async (file, options) => {
      if (options.signal?.aborted) {
        throw new DOMException("Upload cancelled", "AbortError")
      }
      options.onProgress?.({ uploadedBytes: 0, totalBytes: file.size })
      await uploadFileToLibrary(file, {
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(options.folderId ? { folderId: options.folderId } : {}),
      })
      options.onProgress?.({ uploadedBytes: file.size, totalBytes: file.size })
    },
    payloadFor: (entry) => downloadPayloadFor(entry),
    artifactFor: async (entry) =>
      entry.kind === "artifact"
        ? (useArtifactStore.getState().artifacts[entry.sourceId] ?? null)
        : null,
    useInChat: async (entry, newTitle) => {
      const { session } = await resolveUseInChatTarget(newTitle)
      if (mentionCandidateFor(entry)) {
        await stageEntryMention(entry, session.id)
        return { sessionId: session.id, how: "referenced" }
      }
      const how = await attachEntryToSession(entry, session.id)
      return { sessionId: session.id, how: how === "bound" ? "bound" : "attached" }
    },
    createFolder: (name, parentId) =>
      createLibraryFolder({ name, parentFolderId: parentId }).then((folder) => folder.id),
    renameFolder: (folder, name) => renameLibraryFolder(folder.id, name),
    moveFolder: (folder, parentId) => moveLibraryFolder(folder.id, parentId),
    setFolderStyle: (folderId, style) => setLibraryFolderStyle(folderId, style),
    deleteFolder: (folder, mode) => deleteLibraryFolder(folder.id, mode).then(() => null),
    saveCollection: (draft) => saveLibraryCollection(draft),
    deleteCollection: (collectionId) => deleteLibraryCollection(collectionId),
    accessFor: (entry) => resolveFilesEntryAccess(entry),
    revokeSharedLink: (code) => revokeShareLink(code),
  }
}
