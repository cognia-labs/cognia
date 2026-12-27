"use client"

/**
 * The phone's Files bulk dock (ADR-0223 §9): the last row of the page's
 * column while the list is in selection mode.
 *
 *   3 selected                               Select all · Done
 *   [Favorite]  [Move]  [Share]  [Download]  [Trash]
 *
 * In the Trash the actions are Restore and Delete forever. It sits in the
 * column rather than floating (`/files` owns the viewport on the compact
 * shell), so it cannot cover the last row. Every button is a 44px+ target
 * with an icon and a label, and each acts on the whole selection in one write
 * — the same actions as the desktop bar (`files-bulk-bar.tsx`). Share stays
 * in the dock when the library holds it back (a paired phone), disabled and
 * saying where to share instead (ADR-0223 §9).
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
import { impact } from "@/lib/capacitor/haptics"
import type { LibraryFolder } from "@/lib/db/files-library-types"
import type { FilesEntry } from "@/lib/files-library/types"
import { cn } from "@/lib/utils"
import { useFilesLibraryStore } from "@/stores/files-library"

import { useFilesHeldBackHint } from "../files-held-back"

export interface FilesMobileBulkBarProps {
  selected: readonly FilesEntry[]
  /** Items in view, for "Select all". */
  visibleCount: number
  folders: readonly LibraryFolder[]
  trash: boolean
  actions: Pick<FilesActions, "setFavorite" | "exportZip" | "trash" | "restore">
  /** Asks before a zip leaves out what it could not include (`useFilesZipConfirm`). */
  confirmPartialExport: FilesZipConfirm
  onSelectAll: () => void
  onClear: () => void
  /** Leave selection mode. */
  onDone: () => void
}

const DOCK_BUTTON = cn(
  "flex h-auto min-h-14 flex-col items-center justify-center gap-1 rounded-none px-1 py-1.5",
  "text-[11px] font-medium leading-none [&_svg]:size-5"
)

function DockButton({
  label,
  icon: Icon,
  onClick,
  disabled,
  destructive = false,
  testId,
  hint,
}: {
  label: string
  icon: React.ComponentType<{ "aria-hidden"?: boolean }>
  onClick: () => void
  disabled: boolean
  destructive?: boolean
  testId: string
  /** A second, dimmed line: where to do what is disabled here. */
  hint?: string
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      className={cn(DOCK_BUTTON, destructive && "text-destructive hover:text-destructive")}
      disabled={disabled}
      onClick={() => {
        void impact("light")
        onClick()
      }}
      data-testid={testId}
    >
      <Icon aria-hidden />
      {label}
      {hint ? (
        <span className="text-[10px] font-normal text-muted-foreground">{hint}</span>
      ) : null}
    </Button>
  )
}

export function FilesMobileBulkBar({
  selected,
  visibleCount,
  folders,
  trash,
  actions,
  confirmPartialExport,
  onSelectAll,
  onClear,
  onDone,
}: FilesMobileBulkBarProps) {
  const t = useTranslations("files")
  const openMove = useFilesLibraryStore((s) => s.openMove)
  const openDeleteForever = useFilesLibraryStore((s) => s.openDeleteForever)
  const openShare = useFilesLibraryStore((s) => s.openShare)
  const openTags = useFilesLibraryStore((s) => s.openTags)
  const capabilities = capabilitiesFor(useFilesOps(), { entries: selected })
  const hint = useFilesHeldBackHint()
  const shareHeldBack = heldBackOf(capabilities.share)
  const writeHeldBack = heldBackOf(capabilities.write)
  const organizeHeldBack = heldBackOf(capabilities.organize)
  const deleteHeldBack = heldBackOf(capabilities.deleteForever)
  /** Disabled with where to do it instead (or why not), when the library holds it back. */
  const gate = (heldBack: FilesHeldBack | null, none: boolean) =>
    heldBack
      ? {
          disabled: true,
          hint: heldBack.remedy === "desktop" ? t("remote.onDesktop") : hint(heldBack),
        }
      : { disabled: none }
  const count = selected.length
  const none = count === 0
  const allChecked = count > 0 && count >= visibleCount
  const keys = selected.map((entry) => entry.key)
  const allFavorite = !none && selected.every((entry) => entry.favoritedAt !== undefined)

  return (
    <div
      role="toolbar"
      aria-label={t("bulk.aria")}
      className="shrink-0 border-t bg-background pb-[env(safe-area-inset-bottom)]"
      data-testid="files-mobile-bulk-bar"
    >
      <div className="flex min-h-11 items-center gap-1 ps-4 pe-1">
        <span
          className="min-w-0 flex-1 truncate text-sm font-medium tabular-nums"
          aria-live="polite"
          data-testid="files-mobile-bulk-count"
        >
          {none ? t("mobile.selectHint") : t("bulk.selected", { count })}
        </span>
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 px-3 text-sm"
          onClick={allChecked ? onClear : onSelectAll}
          disabled={visibleCount === 0}
          data-testid="files-mobile-select-all"
        >
          {allChecked ? t("mobile.clear") : t("selection.selectAll")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 px-3 text-sm font-semibold"
          onClick={onDone}
          data-testid="files-mobile-select-done"
        >
          {t("mobile.done")}
        </Button>
      </div>
      {trash ? (
        <div className="grid grid-cols-2 border-t">
          <DockButton
            label={t("actions.restore")}
            icon={RotateCcwIcon}
            {...gate(writeHeldBack, none)}
            onClick={() => {
              void actions.restore(selected)
              onDone()
            }}
            testId="files-mobile-bulk-restore"
          />
          <DockButton
            label={t("actions.deleteForever")}
            icon={Trash2Icon}
            destructive
            {...gate(deleteHeldBack, none)}
            onClick={() => openDeleteForever(keys)}
            testId="files-mobile-bulk-delete-forever"
          />
        </div>
      ) : (
        <div className="grid grid-cols-6 border-t">
          <DockButton
            label={allFavorite ? t("mobile.dock.unfavorite") : t("mobile.dock.favorite")}
            icon={allFavorite ? StarOffIcon : StarIcon}
            {...gate(organizeHeldBack, none)}
            onClick={() => void actions.setFavorite(selected, !allFavorite)}
            testId="files-mobile-bulk-favorite"
          />
          <DockButton
            label={t("mobile.dock.tags")}
            icon={TagIcon}
            {...gate(organizeHeldBack, none)}
            onClick={() => openTags(keys)}
            testId="files-mobile-bulk-tags"
          />
          <DockButton
            label={t("mobile.dock.move")}
            icon={FolderInputIcon}
            {...gate(relocateHeldBack(capabilities), none)}
            onClick={() => openMove(keys)}
            testId="files-mobile-bulk-move"
          />
          <DockButton
            label={t("mobile.dock.share")}
            icon={Share2Icon}
            {...gate(shareHeldBack, none)}
            onClick={() => openShare(keys)}
            testId="files-mobile-bulk-share"
          />
          <DockButton
            label={t("mobile.dock.download")}
            icon={DownloadIcon}
            disabled={none}
            onClick={() => void actions.exportZip(selected, folders, confirmPartialExport)}
            testId="files-mobile-bulk-export"
          />
          <DockButton
            label={t("mobile.dock.trash")}
            icon={Trash2Icon}
            destructive
            {...gate(writeHeldBack, none)}
            onClick={() => {
              void actions.trash(selected)
              onDone()
            }}
            testId="files-mobile-bulk-trash"
          />
        </div>
      )}
    </div>
  )
}
