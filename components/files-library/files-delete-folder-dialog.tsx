"use client"

import { useState } from "react"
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
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import type { FilesActions } from "@/hooks/files-library/use-files-actions"
import type { LibraryFolder } from "@/lib/db/files-library-types"
import { folderDescendants } from "@/lib/files-library/dnd"
import { parseTeamFolderId, rebaseTeamSection } from "@/lib/files-library/team-section"
import { useFilesLibraryStore } from "@/stores/files-library"

/**
 * Delete a folder. By default its contents move up a level; the checkbox also
 * removes its subfolders and takes their items out of Folders. Never deletes
 * an item.
 *
 * A team files folder (ADR-0262) is a path prefix, so there is no level to
 * move its files up to: the folder and every file under it go to the
 * workspace's Trash, which the dialog says instead of offering the checkbox.
 *
 * It deletes the folder it was opened on, whatever the list shows by then.
 */
export function FilesDeleteFolderDialog({
  folders,
  actions,
}: {
  folders: readonly LibraryFolder[]
  actions: Pick<FilesActions, "deleteFolder">
}) {
  const t = useTranslations("files")
  const target = useFilesLibraryStore((s) => s.deleteFolderTarget)
  const close = useFilesLibraryStore((s) => s.closeDeleteFolder)
  const setSection = useFilesLibraryStore((s) => s.setSection)
  const team = target ? parseTeamFolderId(target.id) : null
  const [cascade, setCascade] = useState(false)

  const submit = async () => {
    if (!target) return
    const parent = folders.find((folder) => folder.id === target.id)?.parentFolderId
    // A cascade also deletes every folder under this one.
    const gone = cascade ? folderDescendants(folders, target.id) : new Set<string>()
    gone.add(target.id)
    close()
    setCascade(false)
    if (!(await actions.deleteFolder(target, cascade ? "cascade" : "reparent"))) return
    const { section } = useFilesLibraryStore.getState()
    if (team) {
      const next = rebaseTeamSection(section, team.workspaceId, team.path, null)
      if (next) setSection(next)
    } else if (parent !== undefined && section.kind === "folder" && gone.has(section.folderId)) {
      setSection({ kind: "folder", folderId: parent })
    }
  }

  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next) {
          close()
          setCascade(false)
        }
      }}
    >
      <AlertDialogContent
        className="max-h-[85vh] overflow-y-auto"
        data-testid="files-delete-folder-dialog"
      >
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">
            {t("deleteFolderDialog.title", { name: target?.name ?? "" })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {team ? t("team.deleteFolderDescription") : t("deleteFolderDialog.description")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {team ? null : (
          <div className="flex items-start gap-2">
            <Checkbox
              id="files-delete-folder-cascade"
              checked={cascade}
              onCheckedChange={(checked) => setCascade(checked === true)}
              data-testid="files-delete-folder-cascade"
            />
            <Label htmlFor="files-delete-folder-cascade" className="font-normal leading-snug">
              {t("deleteFolderDialog.cascade")}
            </Label>
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>{t("deleteFolderDialog.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => void submit()}
            data-testid="files-delete-folder-confirm"
          >
            {t("deleteFolderDialog.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
