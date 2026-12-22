"use client"

/**
 * "New" (ADR-0223): upload files, start a canvas document (blank or from a
 * template, while the template platform is on), or add a folder.
 * While a folder is in view, uploads are filed in it and a new folder goes
 * inside it; anywhere else they land at the top level.
 *
 * Where the library holds document creation back (a paired device, ADR-0223
 * §9; a team files place, ADR-0262), both document entries stay listed,
 * disabled, saying where to make one instead or why not. In a team place,
 * uploads and new folders go into the folder in view; where changes are held
 * back (a phone, a Viewer) those entries are disabled and say so too.
 */

import { useRef } from "react"
import { useTranslations } from "next-intl"
import {
  ChevronDownIcon,
  FolderPlusIcon,
  FolderUpIcon,
  LayoutTemplateIcon,
  PenLineIcon,
  PlusIcon,
  UploadIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { DocumentTemplateGlyph } from "@/components/document-templates/document-template-glyph"
import { useDocumentTemplates } from "@/hooks/document-templates/use-document-templates"
import { useFilesOps } from "@/hooks/files-library/files-backend"
import type { FilesActions } from "@/hooks/files-library/use-files-actions"
import { entriesFromRelativeFiles } from "@/lib/chat/drop-entries"
import { ROOT_LIBRARY_FOLDER_ID, type LibraryFolder } from "@/lib/db/files-library-types"
import { heldBackOf } from "@/lib/files-library/ops"
import { teamSectionFolderId } from "@/lib/files-library/team-section"
import { useFilesLibraryStore } from "@/stores/files-library"

import { useFilesHeldBackHint } from "./files-held-back"

const DIRECTORY_INPUT_ATTRS: Record<string, string> = {
  webkitdirectory: "",
  directory: "",
}

export function FilesNewMenu({
  actions,
  folders,
  compact = false,
}: {
  actions: Pick<FilesActions, "upload" | "newCanvasDocument" | "newFromTemplate"> &
    Partial<Pick<FilesActions, "uploadTree">>
  folders?: readonly LibraryFolder[]
  /** The phone layout: a 40px "+" instead of the labelled button. */
  compact?: boolean
}) {
  const templates = useDocumentTemplates()
  const t = useTranslations("files")
  const inputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const section = useFilesLibraryStore((s) => s.section)
  const openFolderDialog = useFilesLibraryStore((s) => s.openFolderDialog)
  // A team place's folder is where its uploads and new folders go, its root included.
  const folderId =
    section.kind === "folder"
      ? section.folderId
      : section.kind === "team"
        ? teamSectionFolderId(section)
        : ROOT_LIBRARY_FOLDER_ID
  const { capabilities } = useFilesOps()
  const hint = useFilesHeldBackHint()
  const createHeldBack = heldBackOf(capabilities.createDocuments)
  const writeHeldBack = heldBackOf(capabilities.write)
  // Uploading stays offered where only existing files take changes: a file
  // already there gets a version, and a new path is refused with that reason.
  const addHeldBack = writeHeldBack ?? heldBackOf(capabilities.createFiles)
  const createHint = createHeldBack
    ? createHeldBack.remedy === "desktop"
      ? t("remote.createOnDesktopHint")
      : hint(createHeldBack)
    : undefined
  const targetFolderId = folderId === ROOT_LIBRARY_FOLDER_ID ? undefined : folderId

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        aria-label={t("new.uploadInputAria")}
        data-testid="files-upload-input"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ""
          void actions.upload(files, targetFolderId)
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        {...DIRECTORY_INPUT_ATTRS}
        className="hidden"
        aria-label={t("new.uploadFolderInputAria")}
        data-testid="files-upload-folder-input"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ""
          if (actions.uploadTree) {
            void actions.uploadTree(
              { entries: entriesFromRelativeFiles(files) },
              {
                ...(targetFolderId ? { folderId: targetFolderId } : {}),
                ...(folders ? { existingFolders: folders } : {}),
              }
            )
            return
          }
          void actions.upload(files, targetFolderId)
        }}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {compact ? (
            <Button
              size="icon"
              className="size-10"
              aria-label={t("new.label")}
              data-testid="files-new"
            >
              <PlusIcon aria-hidden />
            </Button>
          ) : (
            <Button size="sm" data-testid="files-new">
              <PlusIcon aria-hidden />
              {t("new.label")}
              <ChevronDownIcon aria-hidden />
            </Button>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onSelect={() => inputRef.current?.click()}
            disabled={writeHeldBack !== null}
            title={writeHeldBack ? hint(writeHeldBack) : undefined}
            data-testid="files-new-upload"
          >
            <UploadIcon aria-hidden />
            {t("new.upload")}
            <HeldBackShortcut heldBack={writeHeldBack} />
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => folderInputRef.current?.click()}
            disabled={addHeldBack !== null}
            title={addHeldBack ? hint(addHeldBack) : undefined}
            data-testid="files-new-upload-folder"
          >
            <FolderUpIcon aria-hidden />
            {t("new.uploadFolder")}
            <HeldBackShortcut heldBack={addHeldBack} />
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => actions.newCanvasDocument()}
            disabled={createHeldBack !== null}
            title={createHint}
            data-testid="files-new-canvas"
          >
            <PenLineIcon aria-hidden />
            {t("new.canvas")}
            <HeldBackShortcut heldBack={createHeldBack} />
          </DropdownMenuItem>
          {createHeldBack ? (
            templates.enabled ? (
              <DropdownMenuItem disabled title={createHint} data-testid="files-new-from-template">
                <LayoutTemplateIcon aria-hidden />
                {t("new.fromTemplate")}
                <HeldBackShortcut heldBack={createHeldBack} />
              </DropdownMenuItem>
            ) : null
          ) : templates.enabled && templates.options && templates.options.length > 0 ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-testid="files-new-from-template">
                <LayoutTemplateIcon aria-hidden />
                {t("new.fromTemplate")}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-80 overflow-y-auto">
                {templates.options.map((template) => (
                  <DropdownMenuItem
                    key={`${template.source}:${template.id}`}
                    onSelect={() => actions.newFromTemplate(template)}
                    data-testid={`files-new-template-${template.id}`}
                  >
                    <DocumentTemplateGlyph icon={template.icon} className="size-4" />
                    <span className="truncate">{template.name}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}
          <DropdownMenuItem
            onSelect={() => openFolderDialog({ mode: "create", parentId: folderId })}
            disabled={addHeldBack !== null}
            title={addHeldBack ? hint(addHeldBack) : undefined}
            data-testid="files-new-folder"
          >
            <FolderPlusIcon aria-hidden />
            {t("new.folder")}
            <HeldBackShortcut heldBack={addHeldBack} />
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}

/** The short "where instead" label a held-back entry carries at its end. */
function HeldBackShortcut({ heldBack }: { heldBack: ReturnType<typeof heldBackOf> }) {
  const t = useTranslations("files")
  const hint = useFilesHeldBackHint()
  if (!heldBack) return null
  return (
    <DropdownMenuShortcut className="tracking-normal">
      {heldBack.remedy === "desktop" ? t("remote.onDesktop") : hint(heldBack)}
    </DropdownMenuShortcut>
  )
}
