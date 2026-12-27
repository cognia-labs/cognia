"use client"

/**
 * The bar over the Files list while items are selected (ADR-0223): favorite,
 * move, export as a zip, share as one link and move to Trash — or, in the Trash, restore and
 * delete forever. Every action takes the whole selection and lands in one
 * write. Esc or "Clear" ends the selection. An action stays on the bar,
 * disabled with why or where to do it, when nothing selected takes it
 * (ADR-0223 §9).
 */

import { useTranslations } from "next-intl"
import {
  DownloadIcon,
  FolderInputIcon,
  RotateCcwIcon,
  Share2Icon,
  StarIcon,
  StarOffIcon,
  TagIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { useFilesOps } from "@/hooks/files-library/files-backend"
import {
  capabilitiesFor,
  heldBackOf,
  relocateHeldBack,
  type FilesHeldBack,
} from "@/lib/files-library/ops"
import type { FilesActions, FilesZipConfirm } from "@/hooks/files-library/use-files-actions"
import type { LibraryFolder } from "@/lib/db/files-library-types"
import type { FilesEntry } from "@/lib/files-library/types"
import { useFilesLibraryStore } from "@/stores/files-library"

import { useFilesHeldBackHint } from "./files-held-back"

export interface FilesBulkBarProps {
  selected: readonly FilesEntry[]
  folders: readonly LibraryFolder[]
  trash: boolean
  actions: Pick<FilesActions, "setFavorite" | "exportZip" | "trash" | "restore">
  /** Asks before a zip leaves out what it could not include (`useFilesZipConfirm`). */
  confirmPartialExport: FilesZipConfirm
  onClear: () => void
}

function BulkButton({
  label,
  icon: Icon,
  onClick,
  testId,
  destructive = false,
  heldBack,
}: {
  label: string
  icon: React.ComponentType<{ className?: string }>
  onClick: () => void
  testId: string
  destructive?: boolean
  /** Why it is disabled here and where to do it instead. */
  heldBack?: string
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={onClick}
      disabled={heldBack !== undefined}
      aria-label={label}
      aria-description={heldBack}
      title={heldBack ?? label}
      className={destructive ? "text-destructive hover:text-destructive" : undefined}
      data-testid={testId}
    >
      <Icon className="size-3.5 @lg/files-bulk:mr-1.5" />
      <span className="hidden @lg/files-bulk:inline">{label}</span>
    </Button>
  )
}

export function FilesBulkBar({
  selected,
  folders,
  trash,
  actions,
  confirmPartialExport,
  onClear,
}: FilesBulkBarProps) {
  const t = useTranslations("files")
  const openMove = useFilesLibraryStore((s) => s.openMove)
  const openDeleteForever = useFilesLibraryStore((s) => s.openDeleteForever)
  const openShare = useFilesLibraryStore((s) => s.openShare)
  const openTags = useFilesLibraryStore((s) => s.openTags)
  const ops = useFilesOps()
  const hint = useFilesHeldBackHint()
  if (selected.length === 0) return null
  const capabilities = capabilitiesFor(ops, { entries: selected })
  /** The held-back label of a button, when this library holds its action back. */
  const gate = (heldBack: FilesHeldBack | null) => (heldBack ? { heldBack: hint(heldBack) } : {})
  const writeHeldBack = heldBackOf(capabilities.write)
  const organizeHeldBack = heldBackOf(capabilities.organize)
  const shareHeldBack = heldBackOf(capabilities.share)
  const keys = selected.map((entry) => entry.key)
  const allFavorite = selected.every((entry) => entry.favoritedAt !== undefined)

  return (
    <div
      className="@container/files-bulk flex shrink-0 items-center gap-2 border-b bg-muted/50 px-4 py-2"
      role="toolbar"
      aria-label={t("bulk.aria")}
      data-testid="files-bulk-bar"
    >
      <span className="text-sm font-medium" aria-live="polite" data-testid="files-bulk-count">
        {t("bulk.selected", { count: selected.length })}
      </span>
      <div className="ml-auto flex items-center gap-1.5">
        {trash ? (
          <>
            <BulkButton
              label={t("actions.restore")}
              icon={RotateCcwIcon}
              onClick={() => {
                void actions.restore(selected)
                onClear()
              }}
              testId="files-bulk-restore"
              {...gate(writeHeldBack)}
            />
            <BulkButton
              label={t("actions.deleteForever")}
              icon={Trash2Icon}
              destructive
              onClick={() => openDeleteForever(keys)}
              testId="files-bulk-delete-forever"
              {...gate(heldBackOf(capabilities.deleteForever))}
            />
          </>
        ) : (
          <>
            <BulkButton
              label={allFavorite ? t("actions.unfavorite") : t("actions.favorite")}
              icon={allFavorite ? StarOffIcon : StarIcon}
              onClick={() => void actions.setFavorite(selected, !allFavorite)}
              testId="files-bulk-favorite"
              {...gate(organizeHeldBack)}
            />
            <BulkButton
              label={t("actions.editTags")}
              icon={TagIcon}
              onClick={() => openTags(keys)}
              testId="files-bulk-tags"
              {...gate(organizeHeldBack)}
            />
            <BulkButton
              label={t("actions.moveToFolder")}
              icon={FolderInputIcon}
              onClick={() => openMove(keys)}
              testId="files-bulk-move"
              {...gate(relocateHeldBack(capabilities))}
            />
            <BulkButton
              label={t("bulk.export")}
              icon={DownloadIcon}
              onClick={() => void actions.exportZip(selected, folders, confirmPartialExport)}
              testId="files-bulk-export"
            />
            <BulkButton
              label={t("actions.share")}
              icon={Share2Icon}
              onClick={() => openShare(keys)}
              testId="files-bulk-share"
              {...(shareHeldBack
                ? {
                    heldBack:
                      shareHeldBack.remedy === "desktop"
                        ? t("remote.shareOnDesktopHint")
                        : hint(shareHeldBack),
                  }
                : {})}
            />
            <BulkButton
              label={t("actions.trash")}
              icon={Trash2Icon}
              destructive
              onClick={() => {
                void actions.trash(selected)
                onClear()
              }}
              testId="files-bulk-trash"
              {...gate(writeHeldBack)}
            />
          </>
        )}
        <Button
          variant="ghost"
          size="sm"
          onClick={onClear}
          aria-label={t("bulk.clear")}
          title={t("bulk.clear")}
          data-testid="files-bulk-clear"
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  )
}
