"use client"

/**
 * Every action the Files page offers (ADR-0223), with the toast that reports
 * it. The writes themselves are the library's `FilesOps`
 * (`lib/files-library/ops.ts`): this device's database, or a paired host's
 * over `files_library_*`; this hook only sequences them and speaks to the user.
 *
 * Bulk actions take a list and write it in one transaction, so a selection
 * lands on every item or on none.
 */

import { useCallback } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { loggers } from "@cognia/logging"

import type { DroppedFileEntry } from "@/lib/chat/drop-entries"
import { LibraryItemError } from "@/lib/db/files-library-items"
import {
  LibraryCollectionError,
  LibraryFolderError,
  type DeleteLibraryFolderMode,
} from "@/lib/db/files-library-folders"
import {
  ROOT_LIBRARY_FOLDER_ID,
  type LibraryFolder,
  type LibraryFolderColor,
  type LibraryFolderIcon,
  type LibrarySmartCollection,
  type LibrarySmartCollectionQuery,
} from "@/lib/db/files-library-types"
import { deleteDocumentTemplate, DocumentTemplateError } from "@/lib/db/document-templates"
import { SessionAssetError } from "@/lib/db/session-assets"
import {
  createDocumentFromTemplate,
  saveDocumentAsTemplate,
  type DocumentTemplateOption,
} from "@/lib/document-templates/service"
import { downloadBlob } from "@/lib/files/download"
import { FilesDuplicateError } from "@/lib/files-library/duplicate"
import {
  collectFilesZip,
  FilesExportError,
  packFilesZip,
  type FilesZipSkipped,
} from "@/lib/files-library/export-zip"
import { goToSession, openFilesEntry } from "@/lib/files-library/open"
import {
  createLocalFilesOps,
  FilesBackendError,
  FilesBatchError,
  FilesUploadSkippedError,
  type FilesFolderRef,
  type FilesHeldBack,
  type FilesOps,
  type FilesTrashedFolder,
  type FilesTrashSummary,
  type FilesUploadConflict,
  type FilesUploadConflictResolution,
} from "@/lib/files-library/ops"
import { FilesRemoteError } from "@/lib/files-library/remote/client"
import { FilesRenameError } from "@/lib/files-library/rename"
import { parseTeamFolderId, rebaseTeamSection } from "@/lib/files-library/team-section"
import type { FilesEntry } from "@/lib/files-library/types"
import { FilesUseInChatError } from "@/lib/files-library/use-in-chat"
import { FilesWorkspaceFileError } from "@/lib/files-library/workspace-files-io"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { useFilesLibraryStore } from "@/stores/files-library"
import { isAbortError, useFilesTransferStore } from "@/stores/files-library/files-transfer-store"
import { useFilesUploadConflictStore } from "@/stores/files-library/files-upload-conflict-store"
import { useProjectStore } from "@/stores/project/project-store"
import { useUIStore } from "@/stores/ui"

const log = loggers.store

/** Error code → `files.errors.*` key; anything unknown reads as a generic failure. */
function errorKey(error: unknown): string {
  if (
    error instanceof LibraryItemError ||
    error instanceof LibraryFolderError ||
    error instanceof LibraryCollectionError ||
    error instanceof FilesUseInChatError ||
    error instanceof FilesRenameError ||
    error instanceof FilesDuplicateError ||
    error instanceof FilesExportError ||
    error instanceof SessionAssetError ||
    error instanceof DocumentTemplateError ||
    error instanceof FilesRemoteError ||
    error instanceof FilesWorkspaceFileError ||
    error instanceof FilesBackendError
  ) {
    return error.code
  }
  return "unknown"
}

/** The reason behind a refusal of something the library holds back, or null for any other. */
function heldBackCause(error: unknown): FilesHeldBack | null {
  if (!(error instanceof FilesBackendError) || error.code !== "team_files_held_back") return null
  const cause = error.cause
  if (cause instanceof FilesBackendError) return heldBackCause(cause)
  return typeof cause === "object" && cause !== null && "reason" in cause && "remedy" in cause
    ? (cause as FilesHeldBack)
    : null
}

const DEFAULT_OPS = createLocalFilesOps()

export interface FilesActions {
  open: (entry: FilesEntry) => Promise<void>
  preview: (entry: FilesEntry) => void
  toggleFavorite: (entry: FilesEntry) => Promise<void>
  setFavorite: (entries: readonly FilesEntry[], favorite: boolean) => Promise<void>
  setTags: (entries: readonly FilesEntry[], tags: readonly string[]) => Promise<boolean>
  moveToFolder: (entries: readonly FilesEntry[], folderId: string | null) => Promise<void>
  /** Into the Trash, with an Undo on the toast. */
  trash: (entries: readonly FilesEntry[]) => Promise<void>
  restore: (entries: readonly FilesEntry[]) => Promise<void>
  /** End trashed items for good, by the rule in `lib/files-library/trash.ts`. */
  deleteForever: (entries: readonly FilesEntry[]) => Promise<void>
  /** Empty the whole Trash as `summary` counted it, where the library counts it. */
  emptyTrash: (summary: FilesTrashSummary) => Promise<void>
  rename: (entry: FilesEntry, name: string) => Promise<boolean>
  duplicate: (entry: FilesEntry) => Promise<void>
  download: (entry: FilesEntry, options?: { saveAs?: boolean }) => Promise<void>
  /**
   * Zip the entries. When some cannot be included, `confirmPartial` asks
   * whether to export the rest, and nothing is downloaded on a no.
   */
  exportZip: (
    entries: readonly FilesEntry[],
    folders: readonly LibraryFolder[],
    confirmPartial: FilesZipConfirm
  ) => Promise<void>
  useInChat: (entry: FilesEntry) => Promise<void>
  goToConversation: (sessionId: string) => Promise<void>
  /** Into Files; into `folderId` when a folder is in view. */
  upload: (files: readonly File[], folderId?: string) => Promise<void>
  /** Upload dropped/picked files while creating or reusing nested folder hierarchies. */
  uploadTree: (
    tree: {
      entries: readonly DroppedFileEntry[]
      emptyDirectories?: readonly (readonly string[])[]
    },
    options?: { folderId?: string; existingFolders?: readonly LibraryFolder[] }
  ) => Promise<void>
  newCanvasDocument: () => void
  /** A new canvas document from a template, opened on the canvas. */
  newFromTemplate: (template: DocumentTemplateOption) => void
  /** Delete a saved template, with an Undo on the toast. */
  deleteTemplate: (template: DocumentTemplateOption) => Promise<void>
  moveFolder: (folder: FilesFolderRef, parentId: string) => Promise<void>
  /** Resolves to whether it was deleted; a folder that went to a Trash has an Undo on the toast. */
  deleteFolder: (folder: FilesFolderRef, mode: DeleteLibraryFolderMode) => Promise<boolean>
  restoreFolder: (folder: FilesTrashedFolder) => Promise<void>
  purgeFolder: (folder: FilesTrashedFolder) => Promise<void>
  setFolderStyle: (
    folderId: string,
    style: { color?: LibraryFolderColor | null; icon?: LibraryFolderIcon | null }
  ) => Promise<void>
  saveCollection: (draft: {
    id?: string
    name: string
    query: LibrarySmartCollectionQuery
  }) => Promise<LibrarySmartCollection | null>
  deleteCollection: (collection: LibrarySmartCollection) => Promise<void>
}

/**
 * Asks whether to export the `written` entries that were read, without the
 * `skipped` ones (ADR-0262, audit F01). Resolves true to go ahead.
 */
export type FilesZipConfirm = (
  skipped: readonly FilesZipSkipped[],
  written: number
) => Promise<boolean>

/**
 * The page's actions over a library's `FilesOps` — this device's own by
 * default, a paired host's when the page runs remote (ADR-0223 §9).
 */
export function useFilesActions(ops: FilesOps = DEFAULT_OPS): FilesActions {
  const t = useTranslations("files")
  const router = useRouter()
  const select = useFilesLibraryStore((s) => s.select)
  const { capabilities } = ops
  const maxBytes = capabilities.maxTransferBytes

  // A code without its own message (an upload refusal, a transport failure)
  // reads as the generic one rather than as a raw key.
  const message = useCallback(
    (error: unknown) => {
      // Refused here, before the library was asked: its reason says more.
      const heldBack = heldBackCause(error)
      if (heldBack && t.has(`heldBack.${heldBack.reason}`)) return t(`heldBack.${heldBack.reason}`)
      const key = `errors.${errorKey(error)}`
      return t.has(key) ? t(key) : t("errors.unknown")
    },
    [t]
  )

  const fail = useCallback(
    (action: string, error: unknown) => {
      log.warn("files action failed", { action, error: String(error) })
      toast.error(message(error))
    },
    [message]
  )

  const deselect = useCallback(
    (entries: readonly FilesEntry[]) => {
      const selected = useFilesLibraryStore.getState().selectedKey
      if (selected && entries.some((entry) => entry.key === selected)) select(null)
    },
    [select]
  )

  const touch = useCallback(
    async (entry: FilesEntry) => {
      try {
        await ops.touch(entry)
      } catch (error) {
        // Recency is a convenience; a failed touch must not block the open.
        log.warn("files touch failed", { key: entry.key, error: String(error) })
      }
    },
    [ops]
  )

  const preview = useCallback(
    (entry: FilesEntry) => {
      select(entry.key)
      void touch(entry)
    },
    [select, touch]
  )

  const open = useCallback(
    async (entry: FilesEntry) => {
      try {
        await touch(entry)
        // Where the item's own surface is another device's, Open reads it here.
        if (capabilities.open === "preview") {
          select(entry.key)
          return
        }
        const target = await openFilesEntry(entry, router)
        if (target === "preview") select(entry.key)
      } catch (error) {
        fail("open", error)
      }
    },
    [router, select, touch, fail, capabilities.open]
  )

  const setFavorite = useCallback(
    async (entries: readonly FilesEntry[], favorite: boolean) => {
      if (entries.length === 0) return
      try {
        await ops.setFavorite(entries, favorite)
        toast.success(
          entries.length === 1
            ? t(favorite ? "toasts.favorited" : "toasts.unfavorited", {
                title: displayTitle(entries[0]!, t),
              })
            : t(favorite ? "toasts.favoritedMany" : "toasts.unfavoritedMany", {
                count: entries.length,
              })
        )
      } catch (error) {
        fail("favorite", error)
      }
    },
    [ops, t, fail]
  )

  const toggleFavorite = useCallback(
    (entry: FilesEntry) => setFavorite([entry], entry.favoritedAt === undefined),
    [setFavorite]
  )

  const setTags = useCallback(
    async (entries: readonly FilesEntry[], tags: readonly string[]) => {
      if (entries.length === 0) return false
      try {
        await ops.setTags(entries, tags)
        toast.success(
          entries.length === 1
            ? t("toasts.tagsSaved", { title: displayTitle(entries[0]!, t) })
            : t("toasts.tagsSavedMany", { count: entries.length })
        )
        return true
      } catch (error) {
        fail("tags", error)
        return false
      }
    },
    [ops, t, fail]
  )

  const moveToFolder = useCallback(
    async (entries: readonly FilesEntry[], folderId: string | null) => {
      const run = async (batch: readonly FilesEntry[]) => {
        if (batch.length === 0) return
        try {
          await ops.moveToFolder(batch, folderId)
          toast.success(
            t(folderId === null ? "toasts.unfiled" : "toasts.moved", { count: batch.length })
          )
        } catch (error) {
          if (error instanceof FilesBatchError && error.succeeded.length > 0) {
            const failedEntries = error.failed.map((item) => item.entry)
            toast.error(
              t("toasts.batchPartial", {
                succeeded: error.succeeded.length,
                failed: failedEntries.length,
              }),
              {
                description: message(error),
                action: {
                  label: t("toasts.retryFailed"),
                  onClick: () => void run(failedEntries),
                },
              }
            )
            return
          }
          fail("move", error)
        }
      }
      await run(entries)
    },
    [ops, t, fail, message]
  )

  const restore = useCallback(
    async (entries: readonly FilesEntry[]) => {
      const run = async (batch: readonly FilesEntry[]) => {
        if (batch.length === 0) return
        try {
          await ops.restore(batch)
          toast.success(t("toasts.restored", { count: batch.length }))
        } catch (error) {
          if (error instanceof FilesBatchError && error.succeeded.length > 0) {
            const failedEntries = error.failed.map((item) => item.entry)
            toast.error(
              t("toasts.batchPartial", {
                succeeded: error.succeeded.length,
                failed: failedEntries.length,
              }),
              {
                description: message(error),
                action: {
                  label: t("toasts.retryFailed"),
                  onClick: () => void run(failedEntries),
                },
              }
            )
            return
          }
          fail("restore", error)
        }
      }
      await run(entries)
    },
    [ops, t, fail, message]
  )

  /** Take back a deletion: `entries` are as that deletion left them, so no later one is undone. */
  const undoTrash = useCallback(
    async (entries: readonly FilesEntry[]) => {
      try {
        await ops.restore(entries)
      } catch (error) {
        if (error instanceof FilesBatchError && error.succeeded.length > 0) {
          toast.error(
            t("toasts.batchPartial", {
              succeeded: error.succeeded.length,
              failed: error.failed.length,
            }),
            { description: message(error) }
          )
          return
        }
        fail("undo-trash", error)
      }
    },
    [ops, t, fail, message]
  )

  const trash = useCallback(
    async (entries: readonly FilesEntry[]) => {
      if (entries.length === 0) return
      try {
        const trashed = await ops.trash(entries)
        deselect(entries)
        toast.success(
          entries.length === 1
            ? t("toasts.trashed", { title: displayTitle(entries[0]!, t) })
            : t("toasts.trashedMany", { count: entries.length }),
          {
            description: t("toasts.trashedHint"),
            action: {
              label: t("toasts.undo"),
              onClick: () => void undoTrash(trashed),
            },
          }
        )
      } catch (error) {
        if (error instanceof FilesBatchError && error.succeeded.length > 0) {
          // Deselect what succeeded, explain the split, and offer Undo for
          // the items that were actually moved into Trash.
          deselect(error.succeeded)
          const trashedEntries = error.succeeded
          toast.error(
            t("toasts.batchPartial", {
              succeeded: trashedEntries.length,
              failed: error.failed.length,
            }),
            {
              description: message(error),
              action: {
                label: t("toasts.undo"),
                onClick: () => void undoTrash(trashedEntries),
              },
            }
          )
          return
        }
        fail("trash", error)
      }
    },
    [ops, deselect, t, fail, message, undoTrash]
  )

  const deleteForever = useCallback(
    async (entries: readonly FilesEntry[]) => {
      const run = async (batch: readonly FilesEntry[]) => {
        if (batch.length === 0) return
        try {
          const outcome = await ops.purge(batch)
          deselect(batch)
          toast.success(
            t("toasts.deletedForever", { count: batch.length }),
            outcome.retired > 0
              ? { description: t("toasts.retiredHint", { count: outcome.retired }) }
              : undefined
          )
        } catch (error) {
          if (error instanceof FilesBatchError && error.succeeded.length > 0) {
            deselect(error.succeeded)
            const failedEntries = error.failed.map((item) => item.entry)
            toast.error(
              t("toasts.batchPartial", {
                succeeded: error.succeeded.length,
                failed: failedEntries.length,
              }),
              {
                description: message(error),
                action: {
                  label: t("toasts.retryFailed"),
                  onClick: () => void run(failedEntries),
                },
              }
            )
            return
          }
          fail("delete-forever", error)
        }
      }
      await run(entries)
    },
    [ops, deselect, t, fail, message]
  )

  const emptyTrash = useCallback(
    async (summary: FilesTrashSummary) => {
      if (!ops.emptyTrash) return
      try {
        const outcome = await ops.emptyTrash(summary)
        select(null)
        toast.success(
          t("toasts.trashEmptied", { files: outcome.purged, folders: outcome.purgedFolders }),
          outcome.skippedPinned > 0
            ? { description: t("toasts.emptyTrashSkippedPinned", { count: outcome.skippedPinned }) }
            : undefined
        )
      } catch (error) {
        fail("empty-trash", error)
      }
    },
    [ops, select, t, fail]
  )

  const rename = useCallback(
    async (entry: FilesEntry, name: string) => {
      try {
        await ops.rename(entry, name)
        toast.success(t("toasts.renamed", { title: name.trim() }))
        return true
      } catch (error) {
        fail("rename", error)
        return false
      }
    },
    [ops, t, fail]
  )

  const duplicate = useCallback(
    async (entry: FilesEntry) => {
      try {
        const projectId = useProjectStore.getState().activeProjectId ?? undefined
        const result = await ops.duplicate(entry, {
          suffix: t("copySuffix"),
          fallbackName: displayTitle(entry, t),
          ...(projectId ? { projectId } : {}),
        })
        toast.success(t("toasts.duplicated", { title: displayTitle(entry, t) }))
        if (result.kind === "upload") select(result.key)
      } catch (error) {
        fail("duplicate", error)
      }
    },
    [ops, select, t, fail]
  )

  /**
   * A team file comes over the network, maybe large: it runs as a
   * cancellable, retryable task in the transfer center (ADR-0262).
   */
  const trackedTeamDownload = useCallback(
    async (entry: FilesEntry, options: { saveAs?: boolean } = {}) => {
      const name = displayTitle(entry, t)
      async function attempt(existingTaskId?: string): Promise<void> {
        const controller = new AbortController()
        const taskId: string =
          existingTaskId ??
          useFilesTransferStore.getState().enqueueTask({
            kind: "team-download",
            name,
            totalBytes: entry.byteSize ?? 0,
            status: "running",
            abortController: controller,
            retryFn: (): Promise<void> => attempt(taskId),
          })
        if (existingTaskId) useFilesTransferStore.getState().markRunning(existingTaskId, controller)
        try {
          const transferOptions = {
            signal: controller.signal,
            onProgress: ({
              loadedBytes,
              totalBytes,
            }: {
              loadedBytes: number
              totalBytes: number
            }) => useFilesTransferStore.getState().updateProgress(taskId, loadedBytes, totalBytes),
          }
          if (ops.downloadToDevice) {
            const saved = await ops.downloadToDevice(entry, {
              ...transferOptions,
              ...(options.saveAs ? { saveAs: true } : {}),
            })
            if (saved.kind === "cancelled") {
              useFilesTransferStore.getState().cancelTask(taskId)
              return
            }
            if (saved.kind === "saved") {
              useFilesTransferStore.getState().markCompleted(taskId)
              const reveal = saved.reveal
              toast.success(
                t("toasts.downloaded", { title: saved.filename }),
                reveal
                  ? {
                      action: {
                        label: t("toasts.showInFolder"),
                        onClick: () => void reveal(),
                      },
                    }
                  : undefined
              )
              return
            }
            downloadBlob(saved.blob, saved.filename)
            useFilesTransferStore.getState().markCompleted(taskId)
            return
          }
          const payload = await ops.payloadFor(entry, transferOptions)
          if (!payload) {
            useFilesTransferStore.getState().markFailed(taskId, t("errors.files_source_missing"))
            toast.error(t("errors.files_source_missing"))
            return
          }
          downloadBlob(payload.blob, payload.filename)
          useFilesTransferStore.getState().markCompleted(taskId)
        } catch (error) {
          if (isAbortError(error) || controller.signal.aborted) {
            useFilesTransferStore.getState().cancelTask(taskId)
            return
          }
          useFilesTransferStore.getState().markFailed(taskId, message(error))
          fail("download", error)
        }
      }
      await attempt()
    },
    [ops, t, message, fail]
  )

  const download = useCallback(
    async (entry: FilesEntry, options: { saveAs?: boolean } = {}) => {
      try {
        if (maxBytes !== undefined && (entry.byteSize ?? 0) > maxBytes) {
          toast.error(
            t(
              ops.mode === "team"
                ? "errors.team_files_page_too_large"
                : "errors.files_remote_too_large"
            )
          )
          return
        }
        if (ops.mode === "team") {
          await trackedTeamDownload(entry, options)
          return
        }
        const payload = await ops.payloadFor(entry)
        if (!payload) {
          toast.error(t("errors.files_source_missing"))
          return
        }
        downloadBlob(payload.blob, payload.filename)
        void touch(entry)
      } catch (error) {
        fail("download", error)
      }
    },
    [ops, maxBytes, t, touch, fail, trackedTeamDownload]
  )

  const exportZip = useCallback(
    async (
      entries: readonly FilesEntry[],
      folders: readonly LibraryFolder[],
      confirmPartial: FilesZipConfirm
    ) => {
      if (entries.length === 0) return
      // Nothing the device may move here: say so by name instead of asking.
      if (maxBytes !== undefined && entries.every((entry) => (entry.byteSize ?? 0) > maxBytes)) {
        toast.error(
          t("errors.files_remote_zip_too_large", {
            name: displayTitle(entries[0]!, t),
            more: entries.length - 1,
          })
        )
        return
      }
      const exportFilename = t("exportFilename")
      const totalEstimate = entries.reduce(
        (sum, entry) =>
          maxBytes !== undefined && (entry.byteSize ?? 0) > maxBytes
            ? sum
            : sum + (entry.byteSize ?? 0),
        0
      )
      const runExport = async (existingTaskId?: string): Promise<void> => {
        const controller = new AbortController()
        const taskId: string =
          existingTaskId ??
          useFilesTransferStore.getState().enqueueTask({
            kind: "export-zip",
            name: exportFilename,
            totalBytes: totalEstimate,
            status: "running",
            abortController: controller,
            retryFn: (): Promise<void> => runExport(taskId),
          })
        if (existingTaskId) {
          useFilesTransferStore.getState().markRunning(existingTaskId, controller)
        }
        let toastId: string | number | undefined = toast.loading(
          t("toasts.exporting", { count: entries.length })
        )
        try {
          const collection = await collectFilesZip(entries, folders, {
            payloadFor: ops.payloadFor,
            signal: controller.signal,
            maxEntryBytes: maxBytes,
            onProgress: ({ loadedBytes, totalBytes }) =>
              useFilesTransferStore.getState().updateProgress(taskId, loadedBytes, totalBytes),
          })
          if (collection.skipped.length > 0) {
            // A zip that silently lacked them would read as complete.
            toast.dismiss(toastId)
            toastId = undefined
            const proceed = await confirmPartial(collection.skipped, collection.written)
            if (!proceed || controller.signal.aborted) {
              useFilesTransferStore.getState().cancelTask(taskId)
              return
            }
          }
          const blob = await packFilesZip(collection, controller.signal)
          downloadBlob(blob, exportFilename)
          useFilesTransferStore.getState().markCompleted(taskId)
          toast.success(t("toasts.exported", { count: collection.written }))
        } catch (error) {
          if (isAbortError(error) || controller.signal.aborted) {
            useFilesTransferStore.getState().cancelTask(taskId)
            return
          }
          useFilesTransferStore.getState().markFailed(taskId, message(error))
          fail("export", error)
        } finally {
          if (toastId !== undefined) toast.dismiss(toastId)
        }
      }
      await runExport()
    },
    [ops, maxBytes, t, fail, message]
  )

  const useInChat = useCallback(
    async (entry: FilesEntry) => {
      try {
        const title = displayTitle(entry, t)
        const outcome = await ops.useInChat(entry, t("newChatTitle", { title }))
        toast.success(
          t(
            outcome.how === "referenced"
              ? "toasts.referenced"
              : outcome.how === "bound"
                ? // On a paired device every file is bound on the host, whatever its size.
                  ops.mode === "remote"
                  ? "toasts.boundOnHost"
                  : "toasts.bound"
                : "toasts.attached",
            { title }
          )
        )
        void touch(entry)
        await goToSession(outcome.sessionId, router)
      } catch (error) {
        fail("use-in-chat", error)
      }
    },
    [ops, router, t, touch, fail]
  )

  const goToConversation = useCallback(
    async (sessionId: string) => {
      try {
        await goToSession(sessionId, router)
      } catch (error) {
        fail("open-conversation", error)
      }
    },
    [router, fail]
  )

  const runTrackedUpload = useCallback(
    async (
      file: File,
      params: {
        projectId?: string
        folderId?: string
        onConflict?: (conflict: FilesUploadConflict) => Promise<FilesUploadConflictResolution>
      }
    ): Promise<boolean> => {
      // Keep upload identity (path, base precondition, sha256, uploadId)
      // stable across retries of this task so a retry never adopts a teammate's newer version.
      const attemptState: Record<string, unknown> = {}
      async function attempt(existingTaskId?: string): Promise<boolean> {
        const controller = new AbortController()
        const taskId =
          existingTaskId ??
          useFilesTransferStore.getState().enqueueTask({
            kind: ops.mode === "team" ? "team-upload" : "upload",
            name: file.name || "file",
            totalBytes: file.size,
            status: "running",
            abortController: controller,
            retryFn: async () => {
              const ok = await attempt(taskId)
              if (ok) toast.success(t("toasts.uploaded", { count: 1 }))
            },
          })
        if (existingTaskId) {
          useFilesTransferStore.getState().markRunning(existingTaskId, controller)
        }
        if (maxBytes !== undefined && file.size > maxBytes) {
          const reason = t(
            ops.mode === "team"
              ? "errors.team_files_page_too_large"
              : "errors.files_remote_too_large"
          )
          useFilesTransferStore.getState().markFailed(taskId, reason)
          toast.error(t("toasts.uploadFailed", { name: file.name, reason }))
          return false
        }
        try {
          await ops.upload(file, {
            ...(params.projectId ? { projectId: params.projectId } : {}),
            ...(params.folderId ? { folderId: params.folderId } : {}),
            ...(params.onConflict ? { onConflict: params.onConflict } : {}),
            signal: controller.signal,
            attemptState,
            onPhase: (phase) => useFilesTransferStore.getState().setPhase(taskId, phase),
            onProgress: ({ uploadedBytes, totalBytes }) =>
              useFilesTransferStore.getState().updateProgress(taskId, uploadedBytes, totalBytes),
          })
          useFilesTransferStore.getState().markCompleted(taskId)
          return true
        } catch (error) {
          if (error instanceof FilesUploadSkippedError) {
            useFilesTransferStore.getState().markCancelled(taskId)
            return false
          }
          if (isAbortError(error) || controller.signal.aborted) {
            useFilesTransferStore.getState().markCancelled(taskId)
            return false
          }
          const reason = message(error)
          useFilesTransferStore.getState().markFailed(taskId, reason)
          log.warn("files upload failed", { name: file.name, error: String(error) })
          toast.error(t("toasts.uploadFailed", { name: file.name, reason }))
          return false
        }
      }
      return attempt()
    },
    [ops, maxBytes, t, message]
  )

  const makeBatchConflictResolver = useCallback(
    (total: number) => {
      if (ops.mode !== "team") return undefined
      let applyAllAction: FilesUploadConflictResolution | null = null
      return (index: number) => async (conflict: FilesUploadConflict) => {
        if (applyAllAction !== null) return applyAllAction
        const decision = await useFilesUploadConflictStore
          .getState()
          .ask(conflict, Math.max(0, total - index - 1))
        if (decision.applyToAll) applyAllAction = decision.action
        return decision.action
      }
    },
    [ops.mode]
  )

  const upload = useCallback(
    async (files: readonly File[], folderId?: string) => {
      if (files.length === 0) return
      const projectId = useProjectStore.getState().activeProjectId ?? undefined
      const toastId = toast.loading(t("toasts.uploading", { count: files.length }))
      const conflictFor = makeBatchConflictResolver(files.length)
      let stored = 0
      for (let index = 0; index < files.length; index++) {
        const file = files[index]!
        if (
          await runTrackedUpload(file, {
            projectId,
            folderId,
            ...(conflictFor ? { onConflict: conflictFor(index) } : {}),
          })
        ) {
          stored += 1
        }
      }
      toast.dismiss(toastId)
      if (stored > 0) toast.success(t("toasts.uploaded", { count: stored }))
    },
    [runTrackedUpload, makeBatchConflictResolver, t]
  )

  const uploadTree = useCallback(
    async (
      tree: {
        entries: readonly DroppedFileEntry[]
        emptyDirectories?: readonly (readonly string[])[]
      },
      options: { folderId?: string; existingFolders?: readonly LibraryFolder[] } = {}
    ) => {
      const emptyDirs = tree.emptyDirectories ?? []
      if (tree.entries.length === 0 && emptyDirs.length === 0) return
      const projectId = useProjectStore.getState().activeProjectId ?? undefined
      const toastId =
        tree.entries.length > 0
          ? toast.loading(t("toasts.uploading", { count: tree.entries.length }))
          : undefined
      const folderCache = new Map<string, string>()
      for (const existing of options.existingFolders ?? []) {
        const cacheKey = `${existing.parentFolderId}\0${existing.name}`
        if (!folderCache.has(cacheKey)) folderCache.set(cacheKey, existing.id)
      }
      let createdFolders = 0
      const ensureFolderChain = async (
        segments: readonly string[]
      ): Promise<string | undefined> => {
        let parentId = options.folderId ?? ROOT_LIBRARY_FOLDER_ID
        for (const raw of segments) {
          const name = raw.trim()
          if (!name) continue
          const cacheKey = `${parentId}\0${name}`
          let folderId = folderCache.get(cacheKey)
          if (!folderId) {
            folderId = await ops.createFolder(name, parentId)
            folderCache.set(cacheKey, folderId)
            createdFolders += 1
          }
          parentId = folderId
        }
        return parentId === ROOT_LIBRARY_FOLDER_ID ? undefined : parentId
      }

      try {
        for (const emptyChain of emptyDirs) {
          try {
            await ensureFolderChain(emptyChain)
          } catch (error) {
            fail("create-folder", error)
          }
        }
        let stored = 0
        const conflictFor = makeBatchConflictResolver(tree.entries.length)
        for (let index = 0; index < tree.entries.length; index++) {
          const { file, folderPath } = tree.entries[index]!
          if (maxBytes !== undefined && file.size > maxBytes) {
            await runTrackedUpload(file, { projectId, folderId: options.folderId })
            continue
          }
          let targetFolderId: string | undefined
          try {
            targetFolderId =
              folderPath.length > 0 ? await ensureFolderChain(folderPath) : options.folderId
          } catch (error) {
            log.warn("files upload failed", { name: file.name, error: String(error) })
            toast.error(t("toasts.uploadFailed", { name: file.name, reason: message(error) }))
            continue
          }
          if (
            await runTrackedUpload(file, {
              projectId,
              folderId: targetFolderId,
              ...(conflictFor ? { onConflict: conflictFor(index) } : {}),
            })
          ) {
            stored += 1
          }
        }
        if (stored > 0) toast.success(t("toasts.uploaded", { count: stored }))
        else if (createdFolders > 0 && tree.entries.length === 0) {
          toast.success(t("toasts.foldersCreated", { count: createdFolders }))
        }
      } finally {
        if (toastId !== undefined) toast.dismiss(toastId)
      }
    },
    [ops, maxBytes, t, message, fail, runTrackedUpload, makeBatchConflictResolver]
  )

  const openOnCanvas = useCallback(
    (id: string) => {
      useArtifactStore.getState().setActiveCanvas(id)
      useUIStore.getState().setSelectedGuild({ kind: "canvas" })
      router.push("/")
    },
    [router]
  )

  // Held back where documents cannot be edited (ADR-0223 §9); the page
  // labels the entry points, and a stray call does nothing.
  const canCreate = capabilities.createDocuments === true

  const newCanvasDocument = useCallback(() => {
    if (!canCreate) return
    const id = useArtifactStore.getState().createCanvasDocument({
      title: t("untitledDocument"),
      content: "",
      language: "markdown",
      type: "text",
      createdBy: "user",
    })
    openOnCanvas(id)
  }, [canCreate, openOnCanvas, t])

  const newFromTemplate = useCallback(
    (template: DocumentTemplateOption) => {
      if (!canCreate) return
      const id = createDocumentFromTemplate(template, {
        createCanvasDocument: (params) => useArtifactStore.getState().createCanvasDocument(params),
      })
      openOnCanvas(id)
    },
    [canCreate, openOnCanvas]
  )

  const deleteTemplate = useCallback(
    async (template: DocumentTemplateOption) => {
      if (!canCreate || template.source !== "user") return
      try {
        await deleteDocumentTemplate(template.id)
        toast.success(t("toasts.templateDeleted", { name: template.name }), {
          action: {
            label: t("toasts.undo"),
            // The undo saves the same template again; it gets a new id, which
            // nothing outside the template list refers to.
            onClick: () =>
              void saveDocumentAsTemplate(template).catch((error: unknown) =>
                fail("restore-template", error)
              ),
          },
        })
      } catch (error) {
        fail("delete-template", error)
      }
    },
    [canCreate, t, fail]
  )

  const moveFolder = useCallback(
    async (folder: FilesFolderRef, parentId: string) => {
      try {
        await ops.moveFolder(folder, parentId)
        // A team folder's id is its path: the place in view may have moved with it.
        const from = parseTeamFolderId(folder.id)
        const into = parseTeamFolderId(parentId)
        if (from && into) {
          const name = from.path.split("/").at(-1) ?? ""
          const to = into.path ? `${into.path}/${name}` : name
          const store = useFilesLibraryStore.getState()
          const next = rebaseTeamSection(store.section, from.workspaceId, from.path, to)
          if (next) store.setSection(next)
        }
        toast.success(t("toasts.folderMoved"))
      } catch (error) {
        fail("move-folder", error)
      }
    },
    [ops, t, fail]
  )

  const restoreFolder = useCallback(
    async (folder: FilesTrashedFolder) => {
      if (!ops.restoreFolder) return
      try {
        const res = await ops.restoreFolder(folder)
        toast.success(t("toasts.folderRestored", { name: folder.name, count: res.restoredEntries }))
      } catch (error) {
        fail("restore-folder", error)
      }
    },
    [ops, t, fail]
  )

  const deleteFolder = useCallback(
    async (folder: FilesFolderRef, mode: DeleteLibraryFolderMode) => {
      try {
        const trashed = await ops.deleteFolder(folder, mode)
        if (trashed) {
          toast.success(t("toasts.folderTrashed", { name: folder.name }), {
            description: t("toasts.trashedHint"),
            action: { label: t("toasts.undo"), onClick: () => void restoreFolder(trashed) },
          })
        }
        return true
      } catch (error) {
        fail("delete-folder", error)
        return false
      }
    },
    [ops, t, fail, restoreFolder]
  )

  const purgeFolder = useCallback(
    async (folder: FilesTrashedFolder) => {
      if (!ops.purgeFolder) return
      try {
        await ops.purgeFolder(folder)
        toast.success(t("toasts.folderPurged", { name: folder.name }))
      } catch (error) {
        fail("purge-folder", error)
      }
    },
    [ops, t, fail]
  )

  const setFolderStyle = useCallback(
    async (
      folderId: string,
      style: { color?: LibraryFolderColor | null; icon?: LibraryFolderIcon | null }
    ) => {
      try {
        await ops.setFolderStyle(folderId, style)
      } catch (error) {
        fail("folder-style", error)
      }
    },
    [ops, fail]
  )

  const saveCollection = useCallback(
    async (draft: { id?: string; name: string; query: LibrarySmartCollectionQuery }) => {
      try {
        const saved = await ops.saveCollection(draft)
        toast.success(
          t(draft.id ? "toasts.collectionUpdated" : "toasts.collectionSaved", { name: saved.name })
        )
        return saved
      } catch (error) {
        fail("save-collection", error)
        return null
      }
    },
    [ops, t, fail]
  )

  const deleteCollection = useCallback(
    async (collection: LibrarySmartCollection) => {
      try {
        await ops.deleteCollection(collection.id)
        const current = useFilesLibraryStore.getState().section
        if (current.kind === "collection" && current.collectionId === collection.id) {
          useFilesLibraryStore.getState().setSection({ kind: "all" })
        }
        toast.success(t("toasts.collectionDeleted", { name: collection.name }))
      } catch (error) {
        fail("delete-collection", error)
      }
    },
    [ops, t, fail]
  )

  return {
    open,
    preview,
    toggleFavorite,
    setFavorite,
    setTags,
    moveToFolder,
    trash,
    restore,
    deleteForever,
    emptyTrash,
    rename,
    duplicate,
    download,
    exportZip,
    useInChat,
    goToConversation,
    upload,
    uploadTree,
    newCanvasDocument,
    newFromTemplate,
    deleteTemplate,
    moveFolder,
    deleteFolder,
    restoreFolder,
    purgeFolder,
    setFolderStyle,
    saveCollection,
    deleteCollection,
  }
}

/** The card title, or the localized fallback for an image without a name. */
export function displayTitle(
  entry: Pick<FilesEntry, "title" | "kind">,
  t: (key: string) => string
): string {
  return entry.title || t(`untitled.${entry.kind}`)
}
