"use client"

/**
 * Pick a folder in a team files workspace (ADR-0262 S5), for "Save to team
 * files": the path from the workspace root, the subfolders of the folder in
 * view, and a new folder. A folder is a path prefix, so a new one is kept
 * only by what is saved into it; the picker lists it under its parent until
 * then and says so.
 *
 * Given `files`, it also lists the files of the folder in view and toggles
 * them, for picking a message's team files (S6); a new folder is offered
 * only with `onCreate`.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  CheckIcon,
  ChevronRightIcon,
  CloudIcon,
  FileIcon,
  FolderIcon,
  FolderPlusIcon,
  RotateCwIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { teamParentPath } from "@/lib/files-library/team-section"
import type { TeamFilesClient } from "@/lib/team-files/client"
import { teamFilesErrorCode } from "@/lib/team-files/files-entries"
import { teamPathKey } from "@/lib/team-files/location"
import { teamSavePath } from "@/lib/team-files/save"
import { cn } from "@/lib/utils"
import type { TeamFileEntry, TeamFileListPage } from "@/types/team-files"

/** Items fetched per page in the picker (A15). */
const PICKER_PAGE_LIMIT = 200

interface Listed {
  folders: { name: string; path: string }[]
  files: TeamFileEntry[]
  nextCursor?: string
}

type FoldersState =
  | { for: string; status: "loading" }
  | ({ for: string; status: "ready"; loadingMore?: boolean } & Listed)
  | { for: string; status: "failed"; code: string }

function mergePickerPage(base: Listed, page: TeamFileListPage, includeFiles: boolean): Listed {
  const folderByKey = new Map(base.folders.map((folder) => [teamPathKey(folder.path), folder]))
  const fileById = new Map(base.files.map((entry) => [entry.id, entry]))
  const applyItems = (items: TeamFileListPage["items"] | undefined) => {
    for (const item of items ?? []) {
      if (item.kind === "folder") {
        folderByKey.set(teamPathKey(item.path), { name: item.name, path: item.path })
      } else if (includeFiles) {
        const { kind: _kind, ...entry } = item
        fileById.set(entry.id, entry)
      }
    }
  }
  applyItems(page.changedBeforeCursor)
  applyItems(page.items)
  return {
    folders: [...folderByKey.values()].sort((a, b) => a.name.localeCompare(b.name)),
    files: [...fileById.values()].sort((a, b) => a.name.localeCompare(b.name)),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

export interface TeamFolderPickerProps {
  client: TeamFilesClient
  workspaceId: string
  workspaceName: string
  /** The folder chosen (`""` is the workspace root). */
  path: string
  onPathChange: (path: string) => void
  /** Folders made in this picker that hold nothing yet. */
  created?: readonly string[]
  /** Offer a new folder; absent hides it. */
  onCreate?: (path: string) => void
  /** List the folder's files too, and toggle them (S6). */
  files?: {
    /** Entry ids picked so far, in any folder. */
    selected: ReadonlySet<string>
    onToggle: (entry: TeamFileEntry) => void
  }
}

export function TeamFolderPicker({
  client,
  workspaceId,
  workspaceName,
  path,
  onPathChange,
  created = [],
  onCreate,
  files,
}: TeamFolderPickerProps) {
  const t = useTranslations("teamFiles.picker")
  const tFiles = useTranslations("files")
  const includeFiles = Boolean(files)
  const readKey = `${workspaceId}\u0000${path}\u0000${includeFiles ? "files" : "folders"}`
  const [state, setState] = useState<FoldersState>({ for: readKey, status: "loading" })
  const [reload, setReload] = useState(0)
  const [draft, setDraft] = useState<string | null>(null)
  const [draftError, setDraftError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  // A folder made here holds nothing yet, so the server has nothing to list in it.
  const madeHere = created.includes(path)

  useEffect(() => {
    abortRef.current?.abort()
    abortRef.current = null
    if (madeHere) return
    const controller = new AbortController()
    abortRef.current = controller
    client
      .list(workspaceId, {
        ...(path ? { prefix: path } : {}),
        ...(includeFiles ? {} : { foldersOnly: true }),
        limit: PICKER_PAGE_LIMIT,
        signal: controller.signal,
      })
      .then((page) => {
        if (controller.signal.aborted) return
        const listed = mergePickerPage({ folders: [], files: [] }, page, includeFiles)
        setState({ for: readKey, status: "ready", ...listed })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAbortError(error)) return
        setState({ for: readKey, status: "failed", code: teamFilesErrorCode(error) })
      })
    return () => {
      controller.abort()
    }
    // `readKey` captures the workspace, folder and files/folders mode.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readKey, client, reload, madeHere])

  const loadMore = useCallback(() => {
    if (
      state.for !== readKey ||
      state.status !== "ready" ||
      !state.nextCursor ||
      state.loadingMore
    ) {
      return
    }
    const cursor = state.nextCursor
    const controller = abortRef.current ?? new AbortController()
    abortRef.current = controller
    setState((prev) =>
      prev.for === readKey && prev.status === "ready" ? { ...prev, loadingMore: true } : prev
    )
    client
      .list(workspaceId, {
        ...(path ? { prefix: path } : {}),
        ...(includeFiles ? {} : { foldersOnly: true }),
        cursor,
        limit: PICKER_PAGE_LIMIT,
        signal: controller.signal,
      })
      .then((page) => {
        if (controller.signal.aborted) return
        setState((prev) => {
          if (prev.for !== readKey || prev.status !== "ready") return prev
          const merged = mergePickerPage(prev, page, includeFiles)
          return { for: readKey, status: "ready", ...merged }
        })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAbortError(error)) return
        setState((prev) =>
          prev.for === readKey && prev.status === "ready" ? { ...prev, loadingMore: false } : prev
        )
      })
  }, [client, includeFiles, path, readKey, state, workspaceId])

  const current: FoldersState = madeHere
    ? { for: readKey, status: "ready", folders: [], files: [] }
    : state.for === readKey
      ? state
      : { for: readKey, status: "loading" }
  const listed = current.status === "ready" ? current.folders : []
  const listedFiles = files && current.status === "ready" ? current.files : []
  const known = new Set(listed.map((folder) => folder.path.toLowerCase()))
  const fresh = created
    .filter(
      (candidate) => teamParentPath(candidate) === path && !known.has(candidate.toLowerCase())
    )
    .map((candidate) => ({ name: candidate.split("/").at(-1)!, path: candidate }))
  const segments = path ? path.split("/") : []

  const submitDraft = () => {
    if (draft === null || !onCreate) return
    try {
      const next = teamSavePath(path, draft)
      setDraft(null)
      setDraftError(null)
      onCreate(next)
      onPathChange(next)
    } catch {
      setDraftError(t("badName"))
    }
  }

  return (
    <div className="flex flex-col gap-2" data-testid="team-folder-picker">
      <nav
        aria-label={t("breadcrumbAria")}
        className="flex min-w-0 flex-wrap items-center gap-1 text-sm text-muted-foreground"
      >
        <button
          type="button"
          onClick={() => onPathChange("")}
          aria-current={segments.length === 0 ? "page" : undefined}
          className={cn(
            "inline-flex items-center gap-1 rounded px-1 py-0.5 hover:text-foreground",
            segments.length === 0 && "font-medium text-foreground"
          )}
          data-testid="team-folder-picker-root"
        >
          <CloudIcon className="size-3.5" aria-hidden />
          {workspaceName}
        </button>
        {segments.map((segment, index) => {
          const segmentPath = segments.slice(0, index + 1).join("/")
          const last = index === segments.length - 1
          return (
            <span key={segmentPath} className="flex items-center gap-1">
              <ChevronRightIcon className="size-3.5" aria-hidden />
              <button
                type="button"
                onClick={() => onPathChange(segmentPath)}
                aria-current={last ? "page" : undefined}
                className={cn(
                  "max-w-[10rem] truncate rounded px-1 py-0.5 hover:text-foreground",
                  last && "font-medium text-foreground"
                )}
                data-testid={`team-folder-picker-crumb-${segmentPath}`}
              >
                {segment}
              </button>
            </span>
          )
        })}
      </nav>

      <div className="max-h-56 min-h-24 overflow-y-auto rounded-md border p-1">
        {current.status === "loading" ? (
          <p
            className="px-2 py-1.5 text-xs text-muted-foreground"
            data-testid="team-folder-picker-loading"
          >
            {t("loading")}
          </p>
        ) : current.status === "failed" ? (
          <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs text-muted-foreground">
            <span data-testid="team-folder-picker-failed">
              {tFiles.has(`errors.${current.code}`)
                ? tFiles(`errors.${current.code}`)
                : t("failed")}
            </span>
            <Button
              variant="ghost"
              size="icon"
              className="size-6"
              aria-label={t("retry")}
              onClick={() => {
                setState({ for: readKey, status: "loading" })
                setReload((value) => value + 1)
              }}
              data-testid="team-folder-picker-retry"
            >
              <RotateCwIcon className="size-3.5" aria-hidden />
            </Button>
          </div>
        ) : listed.length === 0 && fresh.length === 0 && listedFiles.length === 0 ? (
          <p
            className="px-2 py-1.5 text-xs text-muted-foreground"
            data-testid="team-folder-picker-empty"
          >
            {files ? t("emptyFolder") : t("empty")}
          </p>
        ) : (
          <ul className="flex flex-col">
            {[...listed, ...fresh].map((folder) => {
              const isNew = fresh.includes(folder)
              return (
                <li key={folder.path}>
                  <button
                    type="button"
                    onClick={() => onPathChange(folder.path)}
                    className="flex h-8 w-full min-w-0 items-center gap-2 rounded px-2 text-left text-sm hover:bg-accent/60"
                    data-testid={`team-folder-picker-folder-${folder.path}`}
                  >
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="truncate">{folder.name}</span>
                    {isNew ? (
                      <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                        {t("newBadge")}
                      </span>
                    ) : null}
                  </button>
                </li>
              )
            })}
            {listedFiles.map((entry) => {
              const picked = files?.selected.has(entry.id) ?? false
              return (
                <li key={entry.id}>
                  <button
                    type="button"
                    onClick={() => files?.onToggle(entry)}
                    aria-pressed={picked}
                    className={cn(
                      "flex h-8 w-full min-w-0 items-center gap-2 rounded px-2 text-left text-sm hover:bg-accent/60",
                      picked && "bg-accent/40"
                    )}
                    data-testid={`team-folder-picker-file-${entry.path}`}
                  >
                    <FileIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="truncate">{entry.name}</span>
                    {picked ? (
                      <CheckIcon className="ml-auto size-4 shrink-0 text-primary" aria-hidden />
                    ) : null}
                  </button>
                </li>
              )
            })}
            {current.status === "ready" && current.nextCursor ? (
              <li className="pt-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 w-full text-xs"
                  disabled={current.loadingMore}
                  onClick={loadMore}
                  data-testid="team-folder-picker-load-more"
                >
                  {current.loadingMore ? t("loading") : t("loadMore")}
                </Button>
              </li>
            ) : null}
          </ul>
        )}
      </div>

      {!onCreate ? null : draft === null ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="w-fit"
          onClick={() => setDraft("")}
          data-testid="team-folder-picker-new"
        >
          <FolderPlusIcon className="size-3.5" aria-hidden />
          {t("newFolder")}
        </Button>
      ) : (
        <div className="flex flex-col gap-1">
          <div className="flex gap-2">
            <Input
              autoFocus
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  submitDraft()
                }
                if (event.key === "Escape") {
                  event.preventDefault()
                  setDraft(null)
                  setDraftError(null)
                }
              }}
              placeholder={t("newFolderName")}
              aria-label={t("newFolderName")}
              maxLength={255}
              data-testid="team-folder-picker-new-name"
            />
            <Button
              type="button"
              variant="outline"
              onClick={submitDraft}
              disabled={!draft.trim()}
              data-testid="team-folder-picker-create"
            >
              {t("create")}
            </Button>
          </div>
          {draftError ? <p className="text-xs text-destructive">{draftError}</p> : null}
          <p className="text-xs text-muted-foreground">{t("newFolderHint")}</p>
        </div>
      )}
    </div>
  )
}
