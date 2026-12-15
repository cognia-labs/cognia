"use client"

import { Fragment, useCallback, useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import {
  ArrowUpIcon,
  FileIcon,
  FilePlusIcon,
  FolderIcon,
  FolderPlusIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
} from "lucide-react"
import { toast } from "sonner"

import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { grantedWorkspaceRoot, type GrantedWorkspace } from "@/lib/files/granted-workspace"
import type { WorkspaceEntry } from "@/lib/files/types"
import { formatBytes } from "@/lib/storage/usage"

import { EntryNameDialog } from "./entry-name-dialog"
import { GrantedFileView } from "./granted-file-view"
import {
  baseName,
  defaultGrantedWorkspaceFs,
  joinRelPath,
  parentRelPath,
  type GrantedWorkspaceFs,
} from "./granted-workspace-fs"

type NameRequest =
  { kind: "new-file" } | { kind: "new-folder" } | { kind: "rename"; entry: WorkspaceEntry }

export interface GrantedWorkspaceBrowserProps {
  workspace: GrantedWorkspace
  fs?: GrantedWorkspaceFs
  /** Told whenever an open file starts or stops having unsaved changes. */
  onDirtyChange?: (dirty: boolean) => void
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * One granted workspace, folder by folder: a listing that needs `files.read`,
 * and the changes `files.write` allows (new file or folder, rename, move to
 * Trash with undo). Every call names the workspace by id; the Host resolves
 * its path and checks the grant on each one (ADR-0245).
 */
export function GrantedWorkspaceBrowser({
  workspace,
  fs = defaultGrantedWorkspaceFs,
  onDirtyChange,
}: GrantedWorkspaceBrowserProps) {
  const t = useTranslations("devices.grantedWorkspaces.browser")
  const root = useMemo(() => grantedWorkspaceRoot(workspace.workspaceId), [workspace.workspaceId])
  const canRead = workspace.capabilities.includes("files.read")
  const canWrite = workspace.capabilities.includes("files.write")

  const [dir, setDir] = useState("")
  const [listing, setListing] = useState<{
    root: string
    dir: string
    entries: WorkspaceEntry[]
  } | null>(null)
  const entries = listing?.root === root && listing.dir === dir ? listing.entries : []
  const [loading, setLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [generation, setGeneration] = useState(0)
  const [openEntry, setOpenEntry] = useState<WorkspaceEntry | null>(null)
  const [nameRequest, setNameRequest] = useState<NameRequest | null>(null)
  const reload = useCallback(() => setGeneration((value) => value + 1), [])
  const reportDirty = useCallback((dirty: boolean) => onDirtyChange?.(dirty), [onDirtyChange])

  useEffect(() => {
    if (!canRead) return
    let cancelled = false
    void Promise.resolve()
      .then(() => {
        if (!cancelled) {
          setLoading(true)
          setListError(null)
        }
        return fs.listDir(root, dir || undefined)
      })
      .then((next) => {
        if (!cancelled) setListing({ root, dir, entries: next })
      })
      .catch((error: unknown) => {
        if (!cancelled) setListError(errorText(error))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [canRead, dir, fs, generation, root])

  const trash = useCallback(
    async (entry: WorkspaceEntry) => {
      const name = baseName(entry.relPath)
      try {
        const receipt = await fs.trash(root, entry.relPath)
        reload()
        toast.success(t("trashed", { name }), {
          action: {
            label: t("undo"),
            onClick: () => {
              void fs
                .restore(root, receipt.trashId)
                .then(() => {
                  reload()
                  toast.success(t("restored", { name }))
                })
                .catch((error: unknown) =>
                  toast.error(t("restoreError", { name, error: errorText(error) }))
                )
            },
          },
        })
      } catch (error) {
        toast.error(t("trashError", { name, error: errorText(error) }))
      }
    },
    [fs, reload, root, t]
  )

  const submitName = useCallback(
    async (name: string) => {
      if (!nameRequest) return
      const parent = nameRequest.kind === "rename" ? parentRelPath(nameRequest.entry.relPath) : dir
      const target = joinRelPath(parent, name)
      try {
        if (nameRequest.kind === "new-folder") {
          await fs.createDir(root, target)
        } else if (nameRequest.kind === "new-file") {
          await fs.writeChecked(root, target, "", { expectAbsent: true })
        } else {
          await fs.rename(root, nameRequest.entry.relPath, target)
        }
        reload()
      } catch (error) {
        toast.error(t("changeError", { name, error: errorText(error) }))
        throw error
      }
    },
    [dir, fs, nameRequest, reload, root, t]
  )

  if (!canRead) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="granted-workspace-write-only">
        {t("writeOnly")}
      </p>
    )
  }

  if (openEntry) {
    return (
      <GrantedFileView
        key={openEntry.relPath}
        root={root}
        entry={openEntry}
        canWrite={canWrite}
        fs={fs}
        onClose={() => setOpenEntry(null)}
        onDirtyChange={reportDirty}
      />
    )
  }

  const segments = dir ? dir.split("/") : []
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="granted-workspace-browser">
      <div className="flex flex-wrap items-center gap-1">
        <Breadcrumb className="min-w-0 flex-1">
          <BreadcrumbList>
            <BreadcrumbItem>
              {segments.length === 0 ? (
                <BreadcrumbPage>{workspace.displayName}</BreadcrumbPage>
              ) : (
                <BreadcrumbLink asChild>
                  <button type="button" onClick={() => setDir("")}>
                    {workspace.displayName}
                  </button>
                </BreadcrumbLink>
              )}
            </BreadcrumbItem>
            {segments.map((segment, index) => {
              const path = segments.slice(0, index + 1).join("/")
              return (
                <Fragment key={path}>
                  <BreadcrumbSeparator />
                  <BreadcrumbItem>
                    {index === segments.length - 1 ? (
                      <BreadcrumbPage>{segment}</BreadcrumbPage>
                    ) : (
                      <BreadcrumbLink asChild>
                        <button type="button" onClick={() => setDir(path)}>
                          {segment}
                        </button>
                      </BreadcrumbLink>
                    )}
                  </BreadcrumbItem>
                </Fragment>
              )
            })}
          </BreadcrumbList>
        </Breadcrumb>
        <Button
          size="icon"
          variant="ghost"
          className="size-8"
          disabled={!dir}
          onClick={() => setDir(parentRelPath(dir))}
          aria-label={t("up")}
          data-testid="granted-workspace-up"
        >
          <ArrowUpIcon className="size-4" />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="size-8"
          disabled={loading}
          onClick={reload}
          aria-label={t("refresh")}
          data-testid="granted-workspace-refresh"
        >
          <RefreshCwIcon className="size-4" />
        </Button>
        {canWrite ? (
          <>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setNameRequest({ kind: "new-file" })}
              data-testid="granted-workspace-new-file"
            >
              <FilePlusIcon className="mr-1 size-3.5" aria-hidden="true" />
              {t("newFile")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setNameRequest({ kind: "new-folder" })}
              data-testid="granted-workspace-new-folder"
            >
              <FolderPlusIcon className="mr-1 size-3.5" aria-hidden="true" />
              {t("newFolder")}
            </Button>
          </>
        ) : null}
      </div>

      {listError ? (
        <p className="text-xs text-destructive" data-testid="granted-workspace-list-error">
          {t("listError", { error: listError })}
        </p>
      ) : !loading && listing?.dir === dir && entries.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="granted-workspace-empty-folder">
          {t("emptyFolder")}
        </p>
      ) : (
        <ul className="min-h-0 flex-1 divide-y overflow-auto rounded-md border">
          {entries.map((entry) => {
            const name = baseName(entry.relPath)
            return (
              <li
                key={entry.relPath}
                className="flex items-center gap-2 px-2 py-1.5"
                data-testid={`granted-entry-${entry.relPath}`}
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-2 text-left text-sm hover:underline"
                  onClick={() => (entry.isDir ? setDir(entry.relPath) : setOpenEntry(entry))}
                  data-testid={`granted-entry-open-${entry.relPath}`}
                >
                  {entry.isDir ? (
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  ) : (
                    <FileIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  )}
                  <span className="truncate">{name}</span>
                </button>
                {!entry.isDir ? (
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {formatBytes(entry.size)}
                  </span>
                ) : null}
                {canWrite ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-7"
                        aria-label={t("entryActions", { name })}
                        data-testid={`granted-entry-actions-${entry.relPath}`}
                      >
                        <MoreHorizontalIcon className="size-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        onSelect={() => setNameRequest({ kind: "rename", entry })}
                        data-testid={`granted-entry-rename-${entry.relPath}`}
                      >
                        {t("rename")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        variant="destructive"
                        onSelect={() => void trash(entry)}
                        data-testid={`granted-entry-trash-${entry.relPath}`}
                      >
                        {t("trash")}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}

      {nameRequest ? (
        <EntryNameDialog
          key={
            nameRequest.kind === "rename" ? `rename:${nameRequest.entry.relPath}` : nameRequest.kind
          }
          open
          title={
            nameRequest.kind === "new-file"
              ? t("newFileTitle")
              : nameRequest.kind === "new-folder"
                ? t("newFolderTitle")
                : t("renameTitle", { name: baseName(nameRequest.entry.relPath) })
          }
          submitLabel={nameRequest.kind === "rename" ? t("renameSubmit") : t("createSubmit")}
          initialName={nameRequest.kind === "rename" ? baseName(nameRequest.entry.relPath) : ""}
          onOpenChange={(open) => !open && setNameRequest(null)}
          onSubmit={submitName}
        />
      ) : null}
    </div>
  )
}
