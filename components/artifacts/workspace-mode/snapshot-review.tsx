"use client"

/**
 * SnapshotReview: the dock review for a diff that is not the working tree:
 * one chat turn, a whole conversation's net change, one commit, or this branch
 * against a base.
 *
 * Nothing here stages or discards: there is no index behind a turn or a
 * commit. The list and the diff viewer are this component's; what can be done
 * to a file or one of its changes is the host's (`fileActions`,
 * `hunkActions`), so the Conversation changes tab can offer the ledger's
 * apply and undo on the same view the Source Control tab shows commits in.
 * Listing is one call (`listReviewScopeFiles`); a file's diff is read when it
 * is opened (`loadReviewScopeDiff`).
 *
 * Layout follows `WorkspaceReview`: side by side when wide, one pane at a time
 * when stacked, with Back and previous / next file in the diff toolbar — also
 * over a file whose diff cannot be shown, so a stacked reader is never left on
 * a message with no way back to the list.
 *
 * A reveal that named a file opens on that file, in the repository the reveal
 * named when a turn spans several. When the scope does not list it, the review
 * says so rather than opening some other file in its place.
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import {
  ArrowLeftIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  MessageSquarePlusIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { Spinner } from "@/components/ui/spinner"
import { FileTypeIcon } from "@/components/shared/file-type-icon"
import { DiffToolbar, DiffViewer } from "@/components/source-control/diff-viewer"
import {
  sendHunkToChatAction,
  type DiffChatPayload,
  type HunkAction,
} from "@/components/source-control/hunk-actions"
import { splitPath, statusDecoration } from "@/components/source-control/status-decoration"
import { useResizableLayout } from "@/hooks/ui/use-resizable-layout"
import {
  listReviewScopeFiles,
  loadReviewScopeDiff,
  refsForSelection,
  type ReviewScopeFileRef,
  type ReviewScopeRequest,
  type UnavailableReviewRoot,
} from "@/lib/review/scope"
import { cn } from "@/lib/utils"
import type { GitDiff } from "@cognia/plugin-contract/types/git/index"
import type { ReviewScopeSelection } from "@/types/review"

export type SnapshotSelection = Extract<
  ReviewScopeSelection,
  { scope: "lastTurn" | "sessionNet" | "commit" | "branch" }
>

export function isSnapshotSelection(
  selection: ReviewScopeSelection | { scope: "conversation" }
): selection is SnapshotSelection {
  return (
    selection.scope === "lastTurn" ||
    selection.scope === "sessionNet" ||
    selection.scope === "commit" ||
    selection.scope === "branch"
  )
}

export interface SnapshotReviewProps {
  rootPath: string
  selection: SnapshotSelection
  /** Open on this file when it is in the list (a reveal that named one). */
  focusPath?: string | null
  stacked: boolean
  touch: boolean
  /** The scope bar, drawn above the list. */
  header: ReactNode
  /**
   * Hand a file's diff, or one change of it with its lines, to the
   * conversation the review belongs to. Absent where there is no conversation
   * to hand it to; the controls are then absent too.
   */
  onSendToChat?: (payload: DiffChatPayload) => void
  /**
   * Open a file at a line of its new side, from the diff's "open at this
   * change". Absent where there is nowhere to open it.
   */
  onOpenInEditor?: (file: ReviewScopeFileRef, line: number) => void
  /** The host's actions on the open file, drawn at the end of the diff toolbar. */
  fileActions?: (file: ReviewScopeFileRef, diff: GitDiff | null) => ReactNode
  /** The host's actions on the change the reader is on, beside "send to chat". */
  hunkActions?: (file: ReviewScopeFileRef, diff: GitDiff) => HunkAction[]
  /** Bump (number or composite revision key) to list the scope again. */
  revision?: number | string
}

/** Width at or above which snapshot/conversation review shows list and diff side by side. */
export const REVIEW_SPLIT_MIN_WIDTH = 720

type Listing =
  | { state: "loading" }
  | { state: "error"; message: string }
  | {
      state: "ready"
      files: ReviewScopeFileRef[]
      unavailable: UnavailableReviewRoot[]
      missingBaselinePaths?: string[]
    }

/** A read diff. A selected file with no entry for its path is still loading. */
type DiffState =
  | { key: string; path: string; state: "error"; message: string }
  | { key: string; path: string; state: "ready"; diff: GitDiff }

function fileKey(file: ReviewScopeFileRef): string {
  return JSON.stringify([file.repositoryRoot, file.path])
}

function selectionKey(rootPath: string, selection: SnapshotSelection): string {
  return JSON.stringify([rootPath, selection])
}

/**
 * The listed file a reveal named. A turn that spans several repositories can
 * list the same relative path once per repository; the one in the reveal's own
 * root is the one it meant.
 */
function findFocused(
  files: readonly ReviewScopeFileRef[],
  focusPath: string | null,
  rootPath: string
): ReviewScopeFileRef | undefined {
  if (!focusPath) return undefined
  return (
    files.find((file) => file.path === focusPath && file.repositoryRoot === rootPath) ??
    files.find((file) => file.path === focusPath)
  )
}

/** The request a selection reads, for one root (or, for a turn, its runs' roots). */
export function snapshotRequest(
  rootPath: string,
  selection: SnapshotSelection
): ReviewScopeRequest {
  if (selection.scope === "sessionNet") {
    // The ledger knows every root the conversation touched; naming none asks
    // for all of them.
    return { scope: "sessionNet", repositoryRoots: [], defaults: refsForSelection(selection) }
  }
  if (selection.scope === "lastTurn" && selection.runs?.length) {
    return {
      scope: selection.scope,
      repositoryRoots: [...new Set(selection.runs.map((run) => run.workspaceRoot))],
      refsByRoot: Object.fromEntries(
        selection.runs.map((run) => [
          run.workspaceRoot,
          { lastTurnRunId: run.runId, ...(run.origin ? { origin: run.origin } : {}) },
        ])
      ),
    }
  }
  return {
    scope: selection.scope,
    repositoryRoots: [rootPath],
    defaults: refsForSelection(selection),
  }
}

export function SnapshotReview({
  rootPath,
  selection,
  focusPath = null,
  stacked,
  touch,
  header,
  onSendToChat,
  onOpenInEditor,
  fileActions,
  hunkActions: hostHunkActions,
  revision = 0,
}: SnapshotReviewProps) {
  const t = useTranslations("artifacts.workspace")
  const tChanges = useTranslations("artifacts.workspace.changes")
  const tSourceControl = useTranslations("sourceControl")
  const splitLayout = useResizableLayout("cognia-dock-review-split")
  const key = selectionKey(rootPath, selection)
  const request = useMemo<ReviewScopeRequest>(
    () => snapshotRequest(rootPath, selection),
    // `key` is the value identity of (rootPath, selection).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key]
  )

  const [listing, setListing] = useState<{ key: string; value: Listing }>({
    key,
    value: { state: "loading" },
  })
  const [selected, setSelected] = useState<string | null>(null)
  const [pane, setPane] = useState<"list" | "detail">(focusPath ? "detail" : "list")
  const [diff, setDiff] = useState<DiffState | null>(null)

  useEffect(() => {
    let cancelled = false
    listReviewScopeFiles(request)
      .then(({ files, unavailable, missingBaselinePaths }) => {
        if (cancelled) return
        setListing({
          key,
          value: {
            state: "ready",
            files,
            unavailable,
            ...(missingBaselinePaths?.length ? { missingBaselinePaths } : {}),
          },
        })
        const focused = findFocused(files, focusPath, rootPath)
        // A named file that is not listed opens nothing in its place: the
        // review says it is missing and the list is where to pick another.
        // A re-list after an apply or undo keeps the file the reader is on.
        setSelected((current) =>
          current && files.some((file) => fileKey(file) === current)
            ? current
            : focused
              ? fileKey(focused)
              : focusPath || stacked || !files[0]
                ? null
                : fileKey(files[0])
        )
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setListing({
          key,
          value: {
            state: "error",
            message: error instanceof Error ? error.message : String(error),
          },
        })
      })
    return () => {
      cancelled = true
    }
    // A focus or layout change alone must not re-list; a new revision must.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, key, revision])

  const current: Listing = useMemo(
    () => (listing.key === key ? listing.value : { state: "loading" }),
    [listing, key]
  )
  const files = useMemo(() => (current.state === "ready" ? current.files : []), [current])
  const selectedRef = files.find((file) => fileKey(file) === selected) ?? null
  // Until the reader picks a file, a named one the listing lacks is reported.
  const focusMissing =
    Boolean(focusPath) &&
    current.state === "ready" &&
    selected === null &&
    !findFocused(files, focusPath, rootPath)

  useEffect(() => {
    if (!selectedRef || (selectedRef.availability && selectedRef.availability !== "available"))
      return
    let cancelled = false
    loadReviewScopeDiff(request, selectedRef)
      .then((next) => {
        if (!cancelled) setDiff({ key, path: fileKey(selectedRef), state: "ready", diff: next })
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setDiff({
            key,
            path: fileKey(selectedRef),
            state: "error",
            message: error instanceof Error ? error.message : String(error),
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [request, selectedRef, key, revision])

  // A turn across several repositories, or a conversation that touched more
  // than one root, names each file's root.
  const multiRoot = new Set(files.map((file) => file.repositoryRoot)).size > 1
  const index = selectedRef ? files.indexOf(selectedRef) : -1
  const prev = index > 0 ? files[index - 1] : null
  const next = index >= 0 && index < files.length - 1 ? files[index + 1] : null
  const open = useCallback((path: string) => {
    setSelected(path)
    setPane("detail")
  }, [])

  const navButton = cn("text-muted-foreground", touch ? "size-11" : "size-7")
  const leading = (
    <>
      {stacked ? (
        <Button
          type="button"
          variant="ghost"
          size={touch ? "sm" : "xs"}
          className={cn("shrink-0 gap-1 px-1.5", touch && "min-h-11 px-2")}
          onClick={() => setPane("list")}
          aria-label={t("reviewBack")}
          title={t("reviewBack")}
          data-testid="snapshot-review-back"
        >
          <ArrowLeftIcon className="size-4" />
        </Button>
      ) : null}
      <div role="group" aria-label={t("reviewFileNav")} className="flex shrink-0 items-center">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={navButton}
          disabled={!prev}
          onClick={() => prev && open(fileKey(prev))}
          aria-label={t("reviewPrevFile")}
          title={t("reviewPrevFile")}
          data-testid="snapshot-review-prev-file"
        >
          <ChevronLeftIcon className="size-4" />
        </Button>
        {index >= 0 ? (
          <span
            className="min-w-[3.5ch] text-center font-mono text-[11px] text-muted-foreground tabular-nums"
            aria-label={t("reviewFilePositionLabel", { index: index + 1, total: files.length })}
          >
            {t("reviewFilePosition", { index: index + 1, total: files.length })}
          </span>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={navButton}
          disabled={!next}
          onClick={() => next && open(fileKey(next))}
          aria-label={t("reviewNextFile")}
          title={t("reviewNextFile")}
          data-testid="snapshot-review-next-file"
        >
          <ChevronRightIcon className="size-4" />
        </Button>
      </div>
    </>
  )

  const message = (text: string, testId: string) => (
    <div
      className="flex min-h-0 flex-1 items-center justify-center p-4 text-center text-sm text-muted-foreground"
      data-testid={testId}
    >
      {text}
    </div>
  )

  // A picked file whose diff is not shown keeps the diff's toolbar: Back to the
  // list when stacked, previous / next, and the file's name, since there is no
  // diff header to say which file the message is about.
  const fileMessage = (file: ReviewScopeFileRef, text: string, testId: string, end?: ReactNode) => (
    <div className="flex h-full min-h-0 flex-col" data-testid="snapshot-review-file-message">
      <DiffToolbar
        touch={touch}
        end={end}
        start={
          <>
            {leading}
            <span
              className="min-w-0 truncate text-xs text-muted-foreground"
              title={`${file.repositoryRoot}/${file.path}`}
            >
              {file.path}
            </span>
          </>
        }
      />
      {message(text, testId)}
    </div>
  )

  const focusMissingNotice =
    focusMissing && focusPath ? (
      <p
        role="status"
        className={cn(
          "text-sm text-muted-foreground",
          stacked
            ? "shrink-0 border-b bg-muted/30 px-2 py-1.5 text-xs"
            : "flex h-full items-center justify-center p-4 text-center"
        )}
        data-testid="snapshot-review-focus-missing"
      >
        {t("reviewTargetMissing", { path: focusPath })}
      </p>
    ) : null

  const listBody =
    current.state === "loading" ? (
      <div
        className="flex min-h-0 flex-1 items-center justify-center p-4 text-sm text-muted-foreground"
        data-testid="snapshot-review-loading"
      >
        <Spinner className="mr-2 size-4" />
        {t("snapshot.loading")}
      </div>
    ) : current.state === "error" ? (
      message(t("snapshot.listFailed", { error: current.message }), "snapshot-review-error")
    ) : current.unavailable.length > 0 && files.length === 0 ? (
      message(
        t(`snapshot.unavailable.${current.unavailable[0].reason}`),
        "snapshot-review-unavailable"
      )
    ) : current.missingBaselinePaths &&
      current.missingBaselinePaths.length > 0 &&
      files.length === 0 ? (
      message(
        tChanges("missingBaselines", { count: current.missingBaselinePaths.length }),
        "snapshot-review-missing-baselines"
      )
    ) : files.length === 0 ? (
      message(t("snapshot.empty"), "snapshot-review-empty")
    ) : (
      <ul className="min-h-0 flex-1 overflow-y-auto py-1" data-testid="snapshot-review-files">
        {files.map((file) => {
          const deco = file.status ? statusDecoration(file.status) : null
          const { dir, name } = splitPath(file.path)
          return (
            <li key={fileKey(file)}>
              <button
                type="button"
                onClick={() => open(fileKey(file))}
                aria-current={fileKey(file) === selected ? "true" : undefined}
                className={cn(
                  "flex w-full items-center gap-1.5 px-2 text-left text-xs hover:bg-accent",
                  touch ? "min-h-11 py-1" : multiRoot ? "min-h-9 py-1" : "h-7",
                  fileKey(file) === selected && "bg-accent"
                )}
                data-testid={`snapshot-review-file-${file.path}`}
              >
                <FileTypeIcon path={file.path} />
                <span
                  className="min-w-0 flex-1 truncate"
                  title={`${file.repositoryRoot}/${file.path}`}
                >
                  <span className="text-foreground">{name}</span>
                  {dir ? (
                    <span className="ml-1.5 text-[10px] text-muted-foreground">{dir}</span>
                  ) : null}
                  {multiRoot ? (
                    <span className="block truncate text-[10px] text-muted-foreground">
                      {file.repositoryRoot}
                    </span>
                  ) : null}
                </span>
                {deco ? (
                  <span className={cn("w-3 shrink-0 text-center font-mono", deco.colorClass)}>
                    {deco.letter}
                  </span>
                ) : null}
              </button>
            </li>
          )
        })}
      </ul>
    )

  const list = (
    <div className="flex h-full min-h-0 flex-col" data-testid="snapshot-review-list">
      {header}
      {stacked ? focusMissingNotice : null}
      {current.state === "ready" &&
        files.length > 0 &&
        current.unavailable.map((root) => (
          <p
            key={root.repositoryRoot}
            role="status"
            className="px-3 py-2 text-xs text-muted-foreground"
          >
            {root.repositoryRoot}: {t(`snapshot.unavailable.${root.reason}`)}
          </p>
        ))}
      {current.state === "ready" &&
      files.length > 0 &&
      current.missingBaselinePaths &&
      current.missingBaselinePaths.length > 0 ? (
        <p
          role="status"
          data-testid="snapshot-review-missing-baselines"
          className="border-b px-3 py-2 text-xs text-amber-600 dark:text-amber-400"
        >
          {tChanges("missingBaselines", { count: current.missingBaselinePaths.length })}
        </p>
      ) : null}
      {listBody}
    </div>
  )

  const currentDiff =
    diff && selectedRef && diff.key === key && diff.path === fileKey(selectedRef) ? diff : null
  const readyDiff = currentDiff?.state === "ready" ? currentDiff.diff : null
  // A turn that already happened has nothing to stage or discard; what a
  // reader can still do with it is tell the conversation what is wrong, about
  // the whole file or about one change and its lines.
  const sendable =
    onSendToChat && selectedRef && readyDiff && !readyDiff.isBinary && readyDiff.hunks.length > 0
      ? { path: selectedRef.path, diff: readyDiff, send: onSendToChat }
      : null
  const sendHunk = sendable
    ? sendHunkToChatAction(tSourceControl("sendHunkToChat"), sendable.path, sendable.send)
    : null
  const changeActions = [
    ...(sendHunk ? [sendHunk] : []),
    ...(selectedRef && readyDiff && !readyDiff.isBinary && hostHunkActions
      ? hostHunkActions(selectedRef, readyDiff)
      : []),
  ]
  const hostFileActions = selectedRef && fileActions ? fileActions(selectedRef, readyDiff) : null
  const sendFile = sendable ? (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      className={cn(touch && "min-h-11 px-3")}
      data-testid="snapshot-review-send-to-chat"
      aria-label={tSourceControl("sendDiffToChat")}
      title={tSourceControl("sendDiffToChat")}
      onClick={() =>
        sendable.send({
          path: sendable.path,
          diffText: sendable.diff.hunks.map((hunk) => hunk.patch).join("\n"),
        })
      }
    >
      <MessageSquarePlusIcon className="size-3.5" />
    </Button>
  ) : null
  const detail = !selectedRef ? (
    (focusMissingNotice ?? message(t("reviewEmpty"), "snapshot-review-no-selection"))
  ) : selectedRef.availability && selectedRef.availability !== "available" ? (
    fileMessage(
      selectedRef,
      t(`snapshot.diffUnavailable.${selectedRef.availability}`),
      "snapshot-review-diff-unavailable",
      hostFileActions
    )
  ) : currentDiff?.state === "error" ? (
    fileMessage(
      selectedRef,
      t("snapshot.diffFailed", { error: currentDiff.message }),
      "snapshot-review-diff-error",
      hostFileActions
    )
  ) : (
    <DiffViewer
      diff={readyDiff}
      staged={false}
      readOnly
      density={touch ? "touch" : "compact"}
      toolbarStart={leading}
      hunkActions={changeActions.length > 0 ? changeActions : undefined}
      toolbarEnd={
        sendFile || hostFileActions ? (
          <>
            {sendFile}
            {hostFileActions}
          </>
        ) : undefined
      }
      onOpenLine={
        onOpenInEditor && selectedRef && selectedRef.status !== "deleted"
          ? (line) => onOpenInEditor(selectedRef, line)
          : undefined
      }
    />
  )

  return (
    <div
      className="h-full min-h-0 min-w-0"
      data-testid="snapshot-review"
      data-scope={selection.scope}
      data-layout={stacked ? "stacked" : "split"}
    >
      {stacked ? (
        pane === "detail" && selectedRef ? (
          <div className="h-full min-h-0">{detail}</div>
        ) : (
          list
        )
      ) : (
        <ResizablePanelGroup
          orientation="horizontal"
          className="h-full"
          defaultLayout={splitLayout.defaultLayout}
          onLayoutChanged={splitLayout.onLayoutChanged}
        >
          <ResizablePanel id="workspace-review-changes" defaultSize="34%" minSize="22%">
            {list}
          </ResizablePanel>
          <ResizableHandle withHandle />
          <ResizablePanel id="workspace-review-diff" defaultSize="66%" minSize="40%">
            {detail}
          </ResizablePanel>
        </ResizablePanelGroup>
      )}
    </div>
  )
}
