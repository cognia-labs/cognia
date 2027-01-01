"use client"

/**
 * Move one or more entries into a folder, to the Folders root, or out of
 * Folders. Filing keeps an item past its conversation; taking it out drops
 * that unless it is also a favorite.
 *
 * In a team files place (ADR-0262) the choices are that workspace's root
 * and the folders the place has listed (the way down and the folder in view's
 * subfolders); a team file has no "out of Folders", and a folder this person
 * may not change says so and cannot be chosen.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { FolderIcon, FolderMinusIcon, HomeIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Label } from "@/components/ui/label"
import { useFilesOps } from "@/hooks/files-library/files-backend"
import { useEntriesAtOpen } from "@/hooks/files-library/use-entries-at-open"
import type { FilesActions } from "@/hooks/files-library/use-files-actions"
import { ROOT_LIBRARY_FOLDER_ID, type LibraryFolder } from "@/lib/db/files-library-types"
import { flattenLibraryFolders, libraryFolderDescendants } from "@/lib/files-library/folder-tree"
import { capabilitiesFor, heldBackOf } from "@/lib/files-library/ops"
import { parseTeamFolderId, teamFolderId, teamParentPath } from "@/lib/files-library/team-section"
import type { FilesEntry } from "@/lib/files-library/types"
import { cn } from "@/lib/utils"
import type { FilesSection } from "@/types/files-library/places"
import { useFilesLibraryStore } from "@/stores/files-library"

import { FilesFolderGlyph } from "./files-folder-glyph"
import { useFilesHeldBackHint } from "./files-held-back"

const NONE = "__none__"

/** The folder a place's move choices start from, and what its root reads. */
function moveRoot(
  section: FilesSection,
  folders: readonly LibraryFolder[],
  rootLabel: string
): { id: string; label: string; team: boolean } {
  if (section.kind !== "team") return { id: ROOT_LIBRARY_FOLDER_ID, label: rootLabel, team: false }
  const id = teamFolderId(section.workspaceId, "")
  return { id, label: folders.find((folder) => folder.id === id)?.name ?? rootLabel, team: true }
}

/** Why nothing can be put in a folder, as the choices read it; undefined when it can. */
function useFolderHeldBack(): (folderId: string) => string | undefined {
  const ops = useFilesOps()
  const hint = useFilesHeldBackHint()
  return (folderId) => {
    const heldBack = heldBackOf(capabilitiesFor(ops, { folderId }).write)
    return heldBack ? hint(heldBack) : undefined
  }
}

export interface FilesMoveDialogProps {
  entries: readonly FilesEntry[]
  folders: readonly LibraryFolder[]
  actions: Pick<FilesActions, "moveToFolder">
}

export function FilesMoveDialog({ entries, folders, actions }: FilesMoveDialogProps) {
  const t = useTranslations("files")
  const target = useFilesLibraryStore((s) => s.moveTarget)
  const close = useFilesLibraryStore((s) => s.closeMove)
  const section = useFilesLibraryStore((s) => s.section)
  const root = moveRoot(section, folders, t("moveDialog.root"))
  const open = target !== null
  const moving = useEntriesAtOpen(target, entries)
  const initial = moving.length === 1 ? (moving[0]!.folderId ?? root.id) : root.id
  const [choice, setChoice] = useState<{ for: string; value: string } | null>(null)
  const key = target?.join("\n") ?? ""
  const value = choice?.for === key ? choice.value : initial
  const flat = flattenLibraryFolders(folders, root.id)
  const heldBack = useFolderHeldBack()

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogContent className="max-h-[85vh] overflow-y-auto" data-testid="files-move-dialog">
        <DialogHeader>
          <DialogTitle>{t("moveDialog.title")}</DialogTitle>
          <DialogDescription>
            {t("moveDialog.description", { count: moving.length })}
          </DialogDescription>
        </DialogHeader>
        <RadioGroup
          value={value}
          onValueChange={(next) => setChoice({ for: key, value: next })}
          className="max-h-72 gap-1 overflow-y-auto"
        >
          <FolderOption
            id={root.id}
            label={root.label}
            depth={0}
            icon="root"
            heldBack={heldBack(root.id)}
          />
          {flat.map(({ folder, depth }) => (
            <FolderOption
              key={folder.id}
              id={folder.id}
              label={folder.name}
              depth={depth + 1}
              icon="folder"
              folder={folder}
              heldBack={heldBack(folder.id)}
            />
          ))}
          {flat.length === 0 ? (
            <p className="px-2 py-1 text-xs text-muted-foreground">{t("moveDialog.empty")}</p>
          ) : null}
          {root.team ? null : (
            <FolderOption id={NONE} label={t("moveDialog.none")} depth={0} icon="none" />
          )}
        </RadioGroup>
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            {t("moveDialog.cancel")}
          </Button>
          <Button
            disabled={moving.length === 0 || (value !== NONE && heldBack(value) !== undefined)}
            onClick={() => {
              close()
              void actions.moveToFolder(moving, value === NONE ? null : value)
            }}
            data-testid="files-move-confirm"
          >
            {t("moveDialog.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function FolderOption({
  id,
  label,
  depth,
  icon,
  folder,
  heldBack,
  prefix = "files-move",
}: {
  id: string
  label: string
  depth: number
  icon: "root" | "folder" | "none"
  /** Drawn in its own color and glyph. */
  folder?: LibraryFolder
  /** Why it cannot be chosen. */
  heldBack?: string
  prefix?: string
}) {
  const Icon = icon === "root" ? HomeIcon : icon === "none" ? FolderMinusIcon : FolderIcon
  const inputId = `${prefix}-${id}`
  const reasonId = `${inputId}-held-back`
  return (
    <div
      className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 hover:bg-accent/50"
      style={{ paddingLeft: `min(${0.5 + depth}rem, 40%)` }}
    >
      <RadioGroupItem
        value={id}
        id={inputId}
        disabled={heldBack !== undefined}
        aria-describedby={heldBack ? reasonId : undefined}
        data-testid={`${prefix}-option-${id}`}
      />
      <Label
        htmlFor={inputId}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-2 font-normal",
          heldBack ? "cursor-not-allowed text-muted-foreground" : "cursor-pointer"
        )}
      >
        {folder ? (
          <FilesFolderGlyph folder={folder} className="size-4 shrink-0" />
        ) : (
          <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <span className="truncate">{label}</span>
      </Label>
      {heldBack ? (
        <span id={reasonId} className="shrink-0 text-xs text-muted-foreground">
          {heldBack}
        </span>
      ) : null}
    </div>
  )
}

export interface FilesMoveFolderDialogProps {
  folders: readonly LibraryFolder[]
  actions: Pick<FilesActions, "moveFolder">
}

/**
 * Re-parent a folder via menu/keyboard or touch without requiring desktop pointer drag.
 * Excludes the folder itself and all of its descendants so cycles are impossible.
 * It moves the folder it was opened on, whatever the list shows by then.
 */
export function FilesMoveFolderDialog({ folders, actions }: FilesMoveFolderDialogProps) {
  const t = useTranslations("files")
  const moving = useFilesLibraryStore((s) => s.moveFolderTarget)
  const close = useFilesLibraryStore((s) => s.closeMoveFolder)
  const setFolderExpanded = useFilesLibraryStore((s) => s.setFolderExpanded)
  const section = useFilesLibraryStore((s) => s.section)
  const root = moveRoot(section, folders, t("moveFolderDialog.root"))
  const team = moving ? parseTeamFolderId(moving.id) : null
  const initial = team
    ? teamFolderId(team.workspaceId, teamParentPath(team.path))
    : (folders.find((folder) => folder.id === moving?.id)?.parentFolderId ?? root.id)
  const [choice, setChoice] = useState<{ for: string; value: string } | null>(null)
  const key = moving?.id ?? ""
  const value = choice?.for === key ? choice.value : initial
  const excluded = moving ? libraryFolderDescendants(folders, moving.id) : new Set<string>()
  if (moving) excluded.add(moving.id)
  const heldBack = useFolderHeldBack()
  const eligible = flattenLibraryFolders(folders, root.id).filter(
    ({ folder }) => !excluded.has(folder.id)
  )

  return (
    <Dialog open={moving !== null} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto"
        data-testid="files-move-folder-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t("moveFolderDialog.title")}</DialogTitle>
          <DialogDescription>
            {t("moveFolderDialog.description", { name: moving?.name ?? "" })}
          </DialogDescription>
        </DialogHeader>
        <RadioGroup
          value={value}
          onValueChange={(next) => setChoice({ for: key, value: next })}
          className="max-h-72 gap-1 overflow-y-auto"
        >
          <FolderOption
            id={root.id}
            label={root.label}
            depth={0}
            icon="root"
            heldBack={heldBack(root.id)}
            prefix="files-move-folder"
          />
          {eligible.map(({ folder, depth }) => (
            <FolderOption
              key={folder.id}
              id={folder.id}
              label={folder.name}
              depth={depth + 1}
              icon="folder"
              folder={folder}
              heldBack={heldBack(folder.id)}
              prefix="files-move-folder"
            />
          ))}
          {eligible.length === 0 ? (
            <p className="px-2 py-1 text-xs text-muted-foreground">{t("moveFolderDialog.empty")}</p>
          ) : null}
        </RadioGroup>
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            {t("moveFolderDialog.cancel")}
          </Button>
          <Button
            disabled={!moving || heldBack(value) !== undefined}
            onClick={() => {
              if (!moving) return
              close()
              if (value !== root.id) setFolderExpanded(value, true)
              void actions.moveFolder(moving, value)
            }}
            data-testid="files-move-folder-confirm"
          >
            {t("moveFolderDialog.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
