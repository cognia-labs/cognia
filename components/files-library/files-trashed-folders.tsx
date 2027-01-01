"use client"

/**
 * The folders in a Trash, each as the one deletion it was (ADR-0262): folders
 * deleted from the same place at different times look alike but for when that
 * was, who did it and what went with them. Restoring is the button; deleting
 * for good is in the menu beside it, and asks.
 */

import { useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { FolderIcon, MoreHorizontalIcon, RotateCcwIcon, Trash2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { FilesActions } from "@/hooks/files-library/use-files-actions"
import {
  capabilitiesFor,
  heldBackOf,
  type FilesOps,
  type FilesTrashedFolder,
} from "@/lib/files-library/ops"
import { cn } from "@/lib/utils"

import { useFilesHeldBackHint } from "./files-held-back"
import { FilesMenuNodes } from "./files-menu"
import { FilesFolderDeleteDialog } from "./files-trash-dialogs"

/** When the folder was deleted and by whom, and what went with it. */
export function useTrashedFolderFacts(): (folder: FilesTrashedFolder) => {
  deleted: string
  contents?: string
} {
  const t = useTranslations("files")
  const locale = useLocale()
  return ({ trashedAt, trashedBy, contents }) => {
    const date = new Date(trashedAt).toLocaleString(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    })
    return {
      deleted: trashedBy
        ? t("trash.deletedBy", { date, person: trashedBy })
        : t("trash.deletedOn", { date }),
      ...(contents ? { contents: t("trash.contents", contents) } : {}),
    }
  }
}

export interface FilesTrashedFoldersProps {
  folders: readonly FilesTrashedFolder[]
  ops: FilesOps
  actions: Pick<FilesActions, "restoreFolder" | "purgeFolder">
  /** Touch-sized controls, one folder to a line. */
  touch?: boolean
  className?: string
}

export function FilesTrashedFolders({
  folders,
  ops,
  actions,
  touch = false,
  className,
}: FilesTrashedFoldersProps) {
  const t = useTranslations("files")
  const heldBackHint = useFilesHeldBackHint()
  const factsOf = useTrashedFolderFacts()
  const [deleting, setDeleting] = useState<FilesTrashedFolder | null>(null)

  return (
    <>
      {folders.length > 0 ? (
        <section className={className} data-testid="files-trashed-folders">
          <h2 className="mb-2 text-xs font-medium text-muted-foreground">
            {t("trash.trashedFolders")}
          </h2>
          <ul
            className={cn(
              "grid gap-2",
              touch ? "grid-cols-1" : "grid-cols-[repeat(auto-fill,minmax(20rem,1fr))]"
            )}
          >
            {folders.map((folder) => {
              const allowed = capabilitiesFor(ops, { trashedFolder: folder })
              const deleteHeldBack = heldBackOf(allowed.deleteForever)
              const writeHeldBack = heldBackOf(allowed.write)
              const facts = factsOf(folder)
              return (
                <li
                  key={folder.id}
                  className="flex items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2 text-sm"
                  data-testid={`files-trashed-folder-${folder.id}`}
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <FolderIcon
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                    <div className="min-w-0 text-xs text-muted-foreground">
                      <p className="truncate text-sm font-medium text-foreground">{folder.name}</p>
                      <p className="truncate" title={folder.path}>
                        {folder.path}
                      </p>
                      <p>{facts.deleted}</p>
                      {facts.contents ? <p>{facts.contents}</p> : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="sm"
                      variant="outline"
                      className={touch ? "h-11" : "h-7 px-2 text-xs"}
                      disabled={writeHeldBack !== null}
                      title={writeHeldBack ? heldBackHint(writeHeldBack) : undefined}
                      onClick={() => void actions.restoreFolder(folder)}
                      data-testid={`files-restore-folder-${folder.id}`}
                    >
                      <RotateCcwIcon className={touch ? "size-4" : "size-3"} aria-hidden />
                      {t("trash.restoreFolder")}
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          size="icon"
                          variant="ghost"
                          className={touch ? "size-11" : "size-7"}
                          aria-label={t("folders.menu", { name: folder.name })}
                          data-testid={`files-trashed-folder-menu-${folder.id}`}
                        >
                          <MoreHorizontalIcon className="size-4" aria-hidden />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <FilesMenuNodes
                          kind="dropdown"
                          testIdPrefix="files-purge-folder"
                          nodes={[
                            {
                              type: "item",
                              id: folder.id,
                              label: t("trash.deleteFolderForever"),
                              icon: Trash2Icon,
                              destructive: true,
                              ...(deleteHeldBack
                                ? { disabled: true, hint: heldBackHint(deleteHeldBack) }
                                : {}),
                              onSelect: () => setDeleting(folder),
                            },
                          ]}
                        />
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
      ) : null}
      <FilesFolderDeleteDialog
        folder={deleting}
        facts={deleting ? factsOf(deleting) : undefined}
        actions={actions}
        onClose={() => setDeleting(null)}
      />
    </>
  )
}
