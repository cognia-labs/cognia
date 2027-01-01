"use client"

/**
 * The Trash's confirmations (ADR-0223): delete the chosen items forever, empty
 * the whole Trash, and delete a trashed folder forever. They say what "forever"
 * means here — a file uploaded into Files is deleted with its bytes; anything
 * that lives in a conversation or on the canvas leaves Files but stays where it
 * lives; a folder takes what was trashed with it.
 */

import { useTranslations } from "next-intl"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { displayTitle, type FilesActions } from "@/hooks/files-library/use-files-actions"
import type { FilesTrashedFolder } from "@/lib/files-library/ops"
import type { FilesEntry } from "@/lib/files-library/types"
import { useFilesLibraryStore } from "@/stores/files-library"

export interface FilesTrashDialogsProps {
  entries: readonly FilesEntry[]
  actions: Pick<FilesActions, "deleteForever"> & Partial<Pick<FilesActions, "emptyTrash">>
  /** Called after a confirmed delete, so the page can drop its selection. */
  onDeleted?: () => void
}

export function FilesTrashDialogs({ entries, actions, onDeleted }: FilesTrashDialogsProps) {
  const t = useTranslations("files")
  const target = useFilesLibraryStore((s) => s.deleteForeverTarget)
  const closeDelete = useFilesLibraryStore((s) => s.closeDeleteForever)
  const emptyOpen = useFilesLibraryStore((s) => s.emptyTrashOpen)
  const setEmptyOpen = useFilesLibraryStore((s) => s.setEmptyTrashOpen)

  const chosen = target
    ? entries.filter((entry) => target.includes(entry.key) && entry.trashedAt !== undefined)
    : []
  const trashed = entries.filter((entry) => entry.trashedAt !== undefined)

  return (
    <>
      <AlertDialog
        open={target !== null}
        onOpenChange={(next) => (next ? undefined : closeDelete())}
      >
        <AlertDialogContent
          className="max-h-[85vh] overflow-y-auto"
          data-testid="files-delete-forever-dialog"
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">
              {chosen.length === 1
                ? t("trashDialog.deleteOneTitle", { title: displayTitle(chosen[0]!, t) })
                : t("trashDialog.deleteManyTitle", { count: chosen.length })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t("trashDialog.description")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("trashDialog.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={chosen.length === 0}
              onClick={() => {
                void actions.deleteForever(chosen)
                closeDelete()
                onDeleted?.()
              }}
              data-testid="files-delete-forever-confirm"
            >
              {t("trashDialog.deleteConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={emptyOpen} onOpenChange={setEmptyOpen}>
        <AlertDialogContent data-testid="files-empty-trash-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("trashDialog.emptyTitle", { count: trashed.length })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t("trashDialog.description")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("trashDialog.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={trashed.length === 0}
              onClick={() => {
                if (actions.emptyTrash) void actions.emptyTrash(trashed)
                else void actions.deleteForever(trashed)
                setEmptyOpen(false)
                onDeleted?.()
              }}
              data-testid="files-empty-trash-confirm"
            >
              {t("trashDialog.emptyConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export interface FilesFolderDeleteDialogProps {
  /** The trashed folder to ask about; `null` while nothing is asked. */
  folder: FilesTrashedFolder | null
  actions: Pick<FilesActions, "purgeFolder">
  onClose: () => void
}

export function FilesFolderDeleteDialog({
  folder,
  actions,
  onClose,
}: FilesFolderDeleteDialogProps) {
  const t = useTranslations("files")
  return (
    <AlertDialog open={folder !== null} onOpenChange={(next) => (next ? undefined : onClose())}>
      <AlertDialogContent data-testid="files-delete-folder-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">
            {t("trashDialog.deleteFolderTitle", { name: folder?.name ?? "" })}
          </AlertDialogTitle>
          <AlertDialogDescription>{t("trashDialog.folderDescription")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("trashDialog.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              if (folder) void actions.purgeFolder(folder)
              onClose()
            }}
            data-testid="files-delete-folder-confirm"
          >
            {t("trashDialog.deleteConfirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
