"use client"

/**
 * The Trash's confirmations (ADR-0223): delete the chosen items forever, empty
 * the whole Trash, and delete a trashed folder forever. They say what "forever"
 * means here — a file uploaded into Files is deleted with its bytes; anything
 * that lives in a conversation or on the canvas leaves Files but stays where it
 * lives; a team file or folder (ADR-0262) is deleted for everyone in the
 * workspace.
 *
 * Each deletes what it asked about: the items it was opened on, and a Trash as
 * it was counted when it opened.
 */

import { useEffect, useState } from "react"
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
import { Button } from "@/components/ui/button"
import { useFilesOps } from "@/hooks/files-library/files-backend"
import { useEntriesAtOpen } from "@/hooks/files-library/use-entries-at-open"
import { displayTitle, type FilesActions } from "@/hooks/files-library/use-files-actions"
import type { FilesOps, FilesTrashedFolder, FilesTrashSummary } from "@/lib/files-library/ops"
import type { FilesEntry } from "@/lib/files-library/types"
import { useFilesLibraryStore } from "@/stores/files-library"

import { folderErrorKey } from "./files-folder-dialog"

export interface FilesTrashDialogsProps {
  entries: readonly FilesEntry[]
  actions: Pick<FilesActions, "deleteForever" | "emptyTrash">
  /** Called after a confirmed delete, so the page can drop its selection. */
  onDeleted?: () => void
}

export function FilesTrashDialogs({ entries, actions, onDeleted }: FilesTrashDialogsProps) {
  const t = useTranslations("files")
  const trashSummary = useFilesOps().trashSummary
  const target = useFilesLibraryStore((s) => s.deleteForeverTarget)
  const closeDelete = useFilesLibraryStore((s) => s.closeDeleteForever)
  const emptyOpen = useFilesLibraryStore((s) => s.emptyTrashOpen)
  const setEmptyOpen = useFilesLibraryStore((s) => s.setEmptyTrashOpen)

  const chosen = useEntriesAtOpen(target, entries).filter((entry) => entry.trashedAt !== undefined)
  const trashed = entries.filter((entry) => entry.trashedAt !== undefined)
  const one = chosen.length === 1 ? chosen[0] : undefined
  const emptied = (empty: () => Promise<void>) => {
    void empty()
    setEmptyOpen(false)
    onDeleted?.()
  }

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
              {one
                ? t("trashDialog.deleteOneTitle", { title: displayTitle(one, t) })
                : t("trashDialog.deleteManyTitle", { count: chosen.length })}
            </AlertDialogTitle>
            <AlertDialogDescription className="[overflow-wrap:anywhere]">
              {one?.team
                ? t("trashDialog.teamFileDescription", { path: one.team.path })
                : chosen.some((entry) => entry.team)
                  ? t("trashDialog.teamFilesDescription")
                  : t("trashDialog.description")}
            </AlertDialogDescription>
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
          {trashSummary ? (
            <CountedTrash
              count={trashSummary}
              onConfirm={(summary) => emptied(() => actions.emptyTrash(summary))}
            />
          ) : (
            <>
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
                  onClick={() => emptied(() => actions.deleteForever(trashed))}
                  data-testid="files-empty-trash-confirm"
                >
                  {t("trashDialog.emptyConfirm")}
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/**
 * Empty a Trash the library counts itself: how much is loaded on the page says
 * nothing about how much is deleted.
 */
function CountedTrash({
  count,
  onConfirm,
}: {
  count: NonNullable<FilesOps["trashSummary"]>
  onConfirm: (summary: FilesTrashSummary) => void
}) {
  const t = useTranslations("files")
  const [attempt, setAttempt] = useState(0)
  const [answer, setAnswer] = useState<{
    attempt: number
    summary?: FilesTrashSummary
    error?: string
  } | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    count({ signal: controller.signal }).then(
      (summary) => {
        if (!controller.signal.aborted) setAnswer({ attempt, summary })
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setAnswer({ attempt, error: folderErrorKey(error, (key) => t.has(key)) })
      }
    )
    return () => controller.abort()
    // `t` only words a failure; another locale does not count again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count, attempt])

  const { summary, error } = answer?.attempt === attempt ? answer : {}
  const deletable = summary ? summary.files - summary.pinned : 0
  const nothing = summary !== undefined && deletable === 0 && summary.folders === 0

  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>{t("trashDialog.emptyAllTitle")}</AlertDialogTitle>
        <AlertDialogDescription asChild>
          <div className="space-y-2" aria-live="polite" aria-busy={!summary && !error}>
            {error ? (
              <p className="text-destructive" data-testid="files-empty-trash-failed">
                {t("trashDialog.countFailed", { reason: t(error) })}
              </p>
            ) : !summary ? (
              <p data-testid="files-empty-trash-counting">{t("trashDialog.counting")}</p>
            ) : (
              <>
                <p data-testid="files-empty-trash-summary">
                  {nothing
                    ? t("trashDialog.nothingToEmpty")
                    : t("trashDialog.emptyAllDescription", {
                        files: deletable,
                        folders: summary.folders,
                      })}
                </p>
                {summary.pinned > 0 ? (
                  <p data-testid="files-empty-trash-pinned">
                    {t("trashDialog.emptyKeepsPinned", { count: summary.pinned })}
                  </p>
                ) : null}
              </>
            )}
          </div>
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>{t("trashDialog.cancel")}</AlertDialogCancel>
        {error ? (
          <Button
            variant="outline"
            onClick={() => setAttempt((tries) => tries + 1)}
            data-testid="files-empty-trash-retry"
          >
            {t("remote.retry")}
          </Button>
        ) : (
          <AlertDialogAction
            variant="destructive"
            disabled={!summary || nothing}
            onClick={() => {
              if (summary) onConfirm(summary)
            }}
            data-testid="files-empty-trash-confirm"
          >
            {t("trashDialog.emptyConfirm")}
          </AlertDialogAction>
        )}
      </AlertDialogFooter>
    </>
  )
}

export interface FilesFolderDeleteDialogProps {
  /** The trashed folder to ask about; `null` while nothing is asked. */
  folder: FilesTrashedFolder | null
  /** When it was deleted and what went with it, worded (`useTrashedFolderFacts`). */
  facts?: { deleted: string; contents?: string }
  actions: Pick<FilesActions, "purgeFolder">
  onClose: () => void
}

export function FilesFolderDeleteDialog({
  folder,
  facts,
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
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <ul
                className="[overflow-wrap:anywhere] rounded-md border px-3 py-2"
                data-testid="files-delete-folder-facts"
              >
                <li className="font-medium text-foreground">{folder?.path}</li>
                <li>{facts?.deleted}</li>
                {facts?.contents ? <li>{facts.contents}</li> : null}
              </ul>
              <p>{t("trashDialog.folderDescription")}</p>
            </div>
          </AlertDialogDescription>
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
