"use client"

/**
 * A folder's actions (ADR-0223): new subfolder, rename, color, icon, delete.
 * One model for the sidebar tree's right-click menu, its "⋯" button and the
 * folder view's own menu (`FilesMenuNodes`).
 *
 * What the library holds back stays listed and says why (CLAUDE.md rule 7):
 * colors and icons in a team files place (ADR-0262), and every change to a
 * folder this person may only read, or on a phone.
 */

import { useTranslations } from "next-intl"
import {
  FolderInputIcon,
  FolderPlusIcon,
  PaletteIcon,
  PencilIcon,
  ShapesIcon,
  ShieldIcon,
  Trash2Icon,
} from "lucide-react"

import {
  LIBRARY_FOLDER_COLORS,
  LIBRARY_FOLDER_ICONS,
  type LibraryFolder,
} from "@/lib/db/files-library-types"
import { useFilesBackendContext, useFilesOps } from "@/hooks/files-library/files-backend"
import type { FilesActions } from "@/hooks/files-library/use-files-actions"
import { usePort } from "@/hooks/modules/use-port"
import {
  capabilitiesFor,
  heldBackOf,
  relocateHeldBack,
  type FilesHeldBack,
} from "@/lib/files-library/ops"
import { parseTeamFolderId } from "@/lib/files-library/team-section"
import { cn } from "@/lib/utils"
import { useFilesLibraryStore } from "@/stores/files-library"

import { FOLDER_ICON_GLYPHS, FOLDER_SWATCH_CLASSES } from "./files-folder-glyph"
import { useFilesHeldBackHint } from "./files-held-back"
import type { FilesMenuNode } from "./files-menu"

export function useFilesFolderMenu(
  folder: LibraryFolder,
  actions: Pick<FilesActions, "setFolderStyle">
): FilesMenuNode[] {
  const t = useTranslations("files")
  const openFolderDialog = useFilesLibraryStore((s) => s.openFolderDialog)
  const openMoveFolder = useFilesLibraryStore((s) => s.openMoveFolder)
  const openDeleteFolder = useFilesLibraryStore((s) => s.openDeleteFolder)
  const openTeamAccess = useFilesLibraryStore((s) => s.openTeamAccess)
  const setFolderExpanded = useFilesLibraryStore((s) => s.setFolderExpanded)
  const capabilities = capabilitiesFor(useFilesOps(), { folderId: folder.id })
  const backend = useFilesBackendContext()
  const teamFiles = usePort("team-files")
  const parsedTeamFolder = parseTeamFolderId(folder.id)
  const teamFolderMeta = backend?.source.folderMeta?.get(folder.id)
  const hint = useFilesHeldBackHint()
  const gate = (heldBack: FilesHeldBack | null) =>
    heldBack ? { disabled: true, hint: hint(heldBack) } : {}
  const write = gate(heldBackOf(capabilities.write))
  const relocate = gate(relocateHeldBack(capabilities))
  const create = gate(heldBackOf(capabilities.createFiles) ?? heldBackOf(capabilities.write))
  const organize = gate(heldBackOf(capabilities.organize))

  return [
    {
      type: "item",
      id: "new-subfolder",
      label: t("folders.newSubfolder"),
      icon: FolderPlusIcon,
      ...create,
      onSelect: () => {
        setFolderExpanded(folder.id, true)
        openFolderDialog({ mode: "create", parentId: folder.id })
      },
    },
    {
      type: "item",
      id: "rename",
      label: t("folders.rename"),
      icon: PencilIcon,
      ...relocate,
      onSelect: () => openFolderDialog({ mode: "rename", folderId: folder.id, name: folder.name }),
    },
    {
      type: "item",
      id: "move",
      label: t("folders.move"),
      icon: FolderInputIcon,
      ...relocate,
      onSelect: () => openMoveFolder(folder.id),
    },
    ...(parsedTeamFolder && teamFolderMeta?.serverId && teamFiles?.ShareAccessDialog
      ? [
          {
            type: "item",
            id: "team-access",
            label: t("actions.manageAccess"),
            icon: ShieldIcon,
            onSelect: () =>
              openTeamAccess({
                workspaceId: parsedTeamFolder.workspaceId,
                resourceKind: "folder",
                resourceId: teamFolderMeta.serverId,
                name: folder.name,
                path: teamFolderMeta.path,
                folderRevision: teamFolderMeta.revision,
                restricted: teamFolderMeta.restricted,
              }),
          } satisfies FilesMenuNode,
        ]
      : []),
    {
      type: "submenu",
      id: "color",
      label: t("folders.color"),
      icon: PaletteIcon,
      ...organize,
      children: [
        {
          type: "item",
          id: "color-default",
          label: t("folders.colors.default"),
          current: folder.color === undefined,
          leading: <span className="size-3 rounded-full border bg-primary" aria-hidden />,
          onSelect: () => void actions.setFolderStyle(folder.id, { color: null }),
        },
        ...LIBRARY_FOLDER_COLORS.map((color): FilesMenuNode => ({
          type: "item",
          id: `color-${color}`,
          label: t(`folders.colors.${color}`),
          current: folder.color === color,
          leading: (
            <span className={cn("size-3 rounded-full", FOLDER_SWATCH_CLASSES[color])} aria-hidden />
          ),
          onSelect: () => void actions.setFolderStyle(folder.id, { color }),
        })),
      ],
    },
    {
      type: "submenu",
      id: "icon",
      label: t("folders.icon"),
      icon: ShapesIcon,
      ...organize,
      children: LIBRARY_FOLDER_ICONS.map((icon): FilesMenuNode => ({
        type: "item",
        id: `icon-${icon}`,
        label: t(`folders.icons.${icon}`),
        icon: FOLDER_ICON_GLYPHS[icon],
        current: (folder.icon ?? "folder") === icon,
        onSelect: () =>
          void actions.setFolderStyle(folder.id, { icon: icon === "folder" ? null : icon }),
      })),
    },
    { type: "separator", id: "sep-delete" },
    {
      type: "item",
      id: "delete",
      label: t("folders.delete"),
      icon: Trash2Icon,
      destructive: true,
      ...write,
      onSelect: () => openDeleteFolder(folder.id),
    },
  ]
}
