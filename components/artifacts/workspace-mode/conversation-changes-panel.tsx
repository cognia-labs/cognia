"use client"

/**
 * The dock's Conversation changes tab (ADR-0267): what this conversation's
 * agent runs changed, read from the Task Workspace ledger only. Git is the
 * Source Control tab's; a folder that is not a repository still has changes
 * here.
 *
 * - Source: the latest turn, an earlier turn, a run no turn record names, or
 *   the whole conversation's net change (each path from before the first
 *   applied run touched it to what is on disk now).
 * - Changes: the file list and each file's diff (`SnapshotReview`), with the
 *   ledger's actions on a run, a file and a change: Undo, Apply a run that
 *   ran in isolation (whole, one file or one change), settle a conflict, open
 *   the file at the change in the Workspace tab, hand it to the chat.
 * - Files: every resource the runs recorded, generated outputs included, with
 *   its captured text, a preview, and a download.
 * - Activity: the file events the ledger observed while the runs worked.
 *
 * When the conversation's work was pinned as a changeset (ADR-0227), a line at
 * the top says so and links to it in Source Control → Agent changes.
 *
 * Nothing here discards, stages or commits; those are the Source Control
 * tab's, and "discard" only ever means the working tree there.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { ArrowDownToLineIcon, GitPullRequestArrowIcon, RotateCcwIcon } from "lucide-react"

import { buildDiffContextSelection } from "@/components/editor/project/file-chat-context"
import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import type { DiffChatPayload, HunkAction } from "@/components/source-control/hunk-actions"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { useElementWidth } from "@/hooks/use-element-width"
import { useSessionTurnReviews } from "@/hooks/git/use-session-turn-reviews"
import {
  useSessionLedgerRuns,
  type SessionLedgerRun,
} from "@/hooks/task-workspace/use-session-ledger-runs"
import { sourceControlHref } from "@/lib/git/commands"
import type { ReviewScopeFileRef } from "@/lib/review/scope"
import { createScmHost } from "@/lib/scm/host"
import { TERMINAL_CHANGESET_STATES, type AgentChangeset } from "@/lib/scm/types"
import { getTaskPatchSet, undoTaskWorkspace } from "@/lib/task-workspace/client"
import { patchFileAppliedCoverage } from "@/lib/task-workspace/run-changes"
import type { PatchSet } from "@/lib/task-workspace/types"
import { cn } from "@/lib/utils"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { useDockTabsStore, type DockChangesDestination } from "@/stores/artifact/dock-tabs-store"
import { useChatStore } from "@/stores/chat"
import type { GitDiff, GitHunk } from "@/types/git"
import type { ConversationChangesSource } from "@/types/review"

import {
  ConversationChangesSourcePicker,
  defaultChangesSource,
  runsWithoutTurn,
} from "./conversation-changes-source-picker"
import { LedgerActivityView } from "./ledger-activity-view"
import { LedgerFilesView } from "./ledger-files-view"
import { applyLedgerSelection, LedgerRunActions, type LedgerRunRef } from "./ledger-run-actions"
import { REVIEW_SPLIT_MIN_WIDTH, SnapshotReview, type SnapshotSelection } from "./snapshot-review"

type View = "changes" | "files" | "activity"

/**
 * The runs a source reads, each with the task and root the ledger keeps it
 * under. A turn names its runs; a run no record names is found in the ledger;
 * the whole conversation is every run the ledger holds for it.
 */
export function runsForSource(
  source: ConversationChangesSource,
  ledger: readonly SessionLedgerRun[],
  turnRoot?: string
): LedgerRunRef[] {
  const byId = new Map(ledger.map((entry) => [entry.run.runId, entry]))
  const ref = (runId: string, workspaceRoot?: string, origin?: LedgerRunRef["origin"]) => {
    const entry = byId.get(runId)
    const resolvedOrigin = origin ?? entry?.origin
    return {
      runId,
      ...(entry ? { taskId: entry.task.taskId } : {}),
      workspaceRoot: workspaceRoot ?? entry?.task.workspaceRoot ?? "",
      ...(resolvedOrigin ? { origin: resolvedOrigin } : {}),
    }
  }
  if (source.kind === "conversation") {
    return ledger.map((entry) => ref(entry.run.runId, entry.task.workspaceRoot, entry.origin))
  }
  if (source.runs?.length) {
    return source.runs.map((run) => ref(run.runId, run.workspaceRoot, run.origin))
  }
  return [ref(source.runId, turnRoot, source.origin)]
}

/** The selection `SnapshotReview` reads for a source. */
export function snapshotSelectionFor(
  source: ConversationChangesSource,
  sessionId: string
): SnapshotSelection {
  if (source.kind === "conversation") {
    return {
      scope: "sessionNet",
      sessionId,
      ...(source.origin ? { origin: source.origin } : {}),
    }
  }
  return {
    scope: "lastTurn",
    runId: source.runId,
    ...(source.origin ? { origin: source.origin } : {}),
    ...(source.runs?.length ? { runs: source.runs } : {}),
  }
}

/** The changeset worth naming for a conversation: the newest still in flight, else the newest. */
export function conversationChangeset(
  changesets: readonly AgentChangeset[]
): AgentChangeset | null {
  const newest = [...changesets].sort((a, b) => b.updatedAt - a.updatedAt)
  return newest.find((item) => !TERMINAL_CHANGESET_STATES.has(item.state)) ?? newest[0] ?? null
}

export interface ConversationChangesPanelProps {
  sessionId: string
  layout: "desktop" | "mobile"
}

export function ConversationChangesPanel({ sessionId, layout }: ConversationChangesPanelProps) {
  const t = useTranslations("artifacts.workspace.changes")
  const tTask = useTranslations("artifacts.workspace.taskResources")
  const tStates = useTranslations("agentChanges.states")
  const touch = layout === "mobile"
  const turns = useSessionTurnReviews(sessionId)
  const ledger = useSessionLedgerRuns(sessionId)
  const otherRuns = useMemo(() => runsWithoutTurn(ledger.runs, turns), [ledger.runs, turns])
  const addContextSelection = useChatStore((state) => state.addContextSelection)
  const { confirm, dialog } = useConfirmDialog()

  // ── Destination: a reveal names a source and a file; kept for a cold remount.
  const request = useArtifactDockLayoutStore((state) => state.workspaceRevealRequest)
  const clearRequest = useArtifactDockLayoutStore((state) => state.clearWorkspaceRevealRequest)
  const destination = useDockTabsStore(
    (state) => state.bySession[sessionId]?.changesDestination ?? null
  )
  const setDestination = useDockTabsStore((state) => state.setChangesDestination)
  useEffect(() => {
    if (request?.kind !== "changes" || request.sessionId !== sessionId) return
    setDestination(sessionId, request)
    clearRequest(request.id)
  }, [request, sessionId, setDestination, clearRequest])

  const [view, setView] = useState<View>("changes")
  const [chosen, setChosen] = useState<{
    id: string
    source: ConversationChangesSource | null
    focusPath: string | null
    focusRoot: string | null
  } | null>(() => (destination ? fromDestination(destination) : null))
  const [seenDestination, setSeenDestination] = useState(destination?.id ?? null)
  if (destination && destination.id !== seenDestination) {
    setSeenDestination(destination.id)
    setChosen(fromDestination(destination))
    // A14: clicking "View changes" while on Files or Activity returns to Changes.
    setView("changes")
  }

  const source = chosen?.source ?? defaultChangesSource(turns, ledger.runs)
  const turnRoot =
    source.kind === "turn"
      ? turns.find((turn) => turn.runId === source.runId)?.workspaceRoot
      : undefined
  const runs = useMemo(
    () => runsForSource(source, ledger.runs, turnRoot),
    [source, ledger.runs, turnRoot]
  )
  const [revision, setRevision] = useState(0)
  const changed = useCallback(() => {
    setRevision((value) => value + 1)
    ledger.refresh()
  }, [ledger])

  // ── Patch sets: the state each run is in, and what its files hold.
  // F01: include each run's settled state/timestamp from the ledger so a
  // selected run transitioning `running` -> `ready` re-fetches its patch set.
  const ledgerRunMeta = new Map(
    ledger.runs.map((entry) => [entry.run.runId, `${entry.run.state}:${entry.run.settledAt ?? ""}`])
  )
  const runsKey = JSON.stringify(
    runs.map((run) => [run.runId, run.origin ?? null, ledgerRunMeta.get(run.runId) ?? null])
  )
  const [patches, setPatches] = useState<{ key: string; byRun: Map<string, PatchSet | null> }>({
    key: "",
    byRun: new Map(),
  })
  const patchKey = `${runsKey}:${revision}`
  useEffect(() => {
    if (source.kind === "conversation") return
    let cancelled = false
    void Promise.all(
      runs.map(async (run) => {
        try {
          return [run.runId, await getTaskPatchSet(run.runId, run.origin)] as const
        } catch {
          return [run.runId, null] as const
        }
      })
    ).then((entries) => {
      if (!cancelled) setPatches({ key: patchKey, byRun: new Map(entries) })
    })
    return () => {
      cancelled = true
    }
    // `patchKey` is the value identity of `runs` and `revision`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patchKey, source.kind])
  const patchOf = (runId: string) =>
    patches.key === patchKey ? (patches.byRun.get(runId) ?? null) : null

  // ── Changeset: the conversation's pinned work, if any (ADR-0227).
  const [changeset, setChangeset] = useState<AgentChangeset | null>(null)
  useEffect(() => {
    let cancelled = false
    void createScmHost()
      .listChangesets({ sessionId })
      .then((items) => {
        if (!cancelled) setChangeset(conversationChangeset(items))
      })
      .catch(() => {
        if (!cancelled) setChangeset(null)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, revision])

  // ── Layout: side by side when the dock is wide, one pane at a time when not.
  const rootRef = useRef<HTMLDivElement | null>(null)
  const width = useElementWidth(rootRef)
  const stacked = touch || (width > 0 && width < REVIEW_SPLIT_MIN_WIDTH)

  const runOf = (file: ReviewScopeFileRef) =>
    runs.find((run) => run.workspaceRoot === file.repositoryRoot) ?? runs[0] ?? null

  const sendToChat = useCallback(
    (payload: DiffChatPayload) =>
      addContextSelection(buildDiffContextSelection(payload), sessionId),
    [addContextSelection, sessionId]
  )
  const openInWorkspace = useCallback(
    (file: ReviewScopeFileRef, line: number) =>
      useArtifactDockLayoutStore.getState().revealWorkspaceFile({
        sessionId,
        rootPath: file.repositoryRoot,
        relPath: file.path,
        line,
      }),
    [sessionId]
  )

  const applySelection = async (run: LedgerRunRef, path: string, hunkIds: string[]) => {
    try {
      const outcome = await applyLedgerSelection(run, [{ path, hunkIds }], () =>
        confirm({
          title: tTask("irreversibleApplyConfirmTitle"),
          description: tTask("irreversibleApplyConfirm"),
          confirmLabel: tTask("irreversibleApplyConfirmAction"),
          destructive: true,
          testid: "changes-irreversible-apply-confirm",
        })
      )
      if (!outcome) return
      if (outcome.state === "conflict") {
        toast.error(t("conflicted", { count: outcome.conflicts.length }), {
          description: outcome.conflicts.map((conflict) => conflict.path).join("\n"),
        })
      } else toast.success(t("appliedPath", { path }))
    } catch (error) {
      toast.error(
        t("operationFailed", { error: error instanceof Error ? error.message : String(error) })
      )
    } finally {
      changed()
    }
  }

  const revertSelection = async (run: LedgerRunRef, path: string, hunkIds: string[]) => {
    try {
      const outcome = await undoTaskWorkspace(run.runId, run.origin, [{ path, hunkIds }])
      if (outcome.state === "conflict") {
        toast.error(t("conflicted", { count: outcome.conflicts.length }), {
          description: outcome.conflicts.map((conflict) => conflict.path).join("\n"),
        })
      } else toast.success(t("revertedPath", { path }))
    } catch (error) {
      toast.error(
        t("operationFailed", { error: error instanceof Error ? error.message : String(error) })
      )
    } finally {
      changed()
    }
  }

  // Sequential per-file / per-hunk Apply (F02), per-file / per-hunk Revert,
  // and Reapply from Reverted (A06).
  const fileActions = (file: ReviewScopeFileRef) => {
    if (source.kind === "conversation") return null
    const run = runOf(file)
    const patch = run ? patchOf(run.runId) : null
    if (!run || !patch || patch.state === "conflict") return null
    const patchFile = patch.files.find((candidate) => candidate.path === file.path)
    if (!patchFile) return null
    const coverage = patchFileAppliedCoverage(patch, patchFile)
    const showApply = coverage.status !== "full"
    const showRevert = coverage.status !== "none" && patch.state === "applied" && patch.reversible
    if (!showApply && !showRevert) return null
    return (
      <div className="flex items-center gap-1">
        {showApply ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className={cn(touch && "min-h-11 px-3")}
            onClick={() => void applySelection(run, file.path, [])}
            data-testid="changes-apply-file"
          >
            <ArrowDownToLineIcon className="size-3.5" />
            {patch.state === "reverted" ? t("reapplyFile") : tTask("applyFile")}
          </Button>
        ) : null}
        {showRevert ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className={cn(touch && "min-h-11 px-3")}
            onClick={() => void revertSelection(run, file.path, [])}
            data-testid="changes-revert-file"
          >
            <RotateCcwIcon className="size-3.5" />
            {t("revertFile")}
          </Button>
        ) : null}
      </div>
    )
  }
  const hunkActions = (file: ReviewScopeFileRef, diff: GitDiff): HunkAction[] => {
    if (source.kind === "conversation") return []
    const run = runOf(file)
    const patch = run ? patchOf(run.runId) : null
    const patchFile = patch?.files.find((candidate) => candidate.path === file.path)
    // The diff is the ledger's own hunks in order; anything else (a legacy
    // reconstruction) cannot be mapped back to a hunk id, so offers nothing.
    if (!run || !patch || patch.state === "conflict" || !patchFile) return []
    if (patchFile.hunks.length !== diff.hunks.length) return []
    const coverage = patchFileAppliedCoverage(patch, patchFile)
    const hunkIdOf = (hunk: GitHunk) => {
      const index = diff.hunks.indexOf(hunk)
      return index >= 0 ? patchFile.hunks[index]?.id : undefined
    }
    const actions: HunkAction[] = []
    if (coverage.status !== "full") {
      actions.push({
        icon: "apply",
        label: t("applyChange"),
        when: (hunk: GitHunk) => {
          const id = hunkIdOf(hunk)
          return Boolean(id && !coverage.appliedHunkIds.has(id))
        },
        onClick: (hunk: GitHunk) => {
          const id = hunkIdOf(hunk)
          if (id) void applySelection(run, file.path, [id])
        },
      })
    }
    if (coverage.status !== "none" && patch.state === "applied" && patch.reversible) {
      actions.push({
        icon: "revert",
        label: t("revertChange"),
        when: (hunk: GitHunk) => {
          const id = hunkIdOf(hunk)
          return Boolean(id && coverage.appliedHunkIds.has(id))
        },
        onClick: (hunk: GitHunk) => {
          const id = hunkIdOf(hunk)
          if (id) void revertSelection(run, file.path, [id])
        },
      })
    }
    return actions
  }

  // A12: an explicit historical reveal (carrying its own `origin`) must never
  // be masked by the current Host's empty ledger list.
  // F03: a ledger read error with no turn projections renders an explicit
  // error state with Retry, never the generic "No changes" empty state.
  const hasExplicitSource = chosen?.source != null
  const loadFailed =
    !hasExplicitSource &&
    turns.length === 0 &&
    ledger.runs.length === 0 &&
    !ledger.loading &&
    Boolean(ledger.error)
  const empty =
    !hasExplicitSource &&
    turns.length === 0 &&
    ledger.runs.length === 0 &&
    !ledger.loading &&
    !ledger.error
  const activeOrigin =
    source.origin ??
    runs[0]?.origin ??
    (source.kind === "conversation" ? turns[0]?.origin : undefined)
  const selection = snapshotSelectionFor(
    source.kind === "conversation" && activeOrigin ? { ...source, origin: activeOrigin } : source,
    sessionId
  )
  // R3-P1 #4: when an explicit historical reveal targets a remote Host absent
  // from the current Host's `ledger.runs`, derive `taskId` from the fetched
  // `PatchSet` so `LedgerFilesView` still receives its `taskIds`.
  const fileTaskIds = [
    ...new Set(
      runs.flatMap((run) => {
        const id = run.taskId ?? patchOf(run.runId)?.taskId
        return id ? [id] : []
      })
    ),
  ]
  const focusPath = chosen?.focusPath ?? null
  const rootPath = chosen?.focusRoot ?? runs[0]?.workspaceRoot ?? ""

  const toolbar = (
    <div
      className={cn(
        "flex min-w-0 shrink-0 items-center gap-2 border-b bg-muted/20 px-2 py-1",
        touch && "flex-wrap"
      )}
      data-testid="changes-toolbar"
    >
      <ConversationChangesSourcePicker
        value={source}
        onChange={(next) =>
          setChosen({ id: `pick:${Date.now()}`, source: next, focusPath: null, focusRoot: null })
        }
        turns={turns}
        otherRuns={otherRuns}
        density={touch ? "touch" : "compact"}
      />
      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        value={view}
        onValueChange={(next) => {
          if (next) setView(next as View)
        }}
        aria-label={t("viewLabel")}
        className={cn(touch ? "w-full" : "ml-auto")}
        data-testid="changes-view-switch"
      >
        {(["changes", "files", "activity"] as const).map((item) => (
          <ToggleGroupItem
            key={item}
            value={item}
            className={cn("text-xs", touch ? "h-9 flex-1" : "h-7 px-2")}
            data-testid={`changes-view-${item}`}
          >
            {t(`view.${item}`)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  )

  const changesetLine = changeset ? (
    <div
      className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs"
      data-testid="changes-changeset"
    >
      <GitPullRequestArrowIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">
        {t("changeset", { state: tStates(changeset.state), title: changeset.title })}
      </span>
      <Link
        href={sourceControlHref(changeset.sourceRoot, undefined, changeset.changesetId)}
        className="shrink-0 font-medium text-primary hover:underline"
        data-testid="changes-changeset-link"
      >
        {t("openChangeset")}
      </Link>
    </div>
  ) : null

  const runRows =
    source.kind === "turn" ? (
      <div className="flex shrink-0 flex-col gap-1 border-b px-2 py-1.5" data-testid="changes-runs">
        {runs.map((run) => (
          <LedgerRunActions
            key={run.runId}
            run={run}
            patch={patchOf(run.runId)}
            showRoot={runs.length > 1}
            onChanged={changed}
            density={touch ? "touch" : "compact"}
          />
        ))}
      </div>
    ) : (
      <p
        className="shrink-0 border-b px-3 py-1.5 text-[11px] text-muted-foreground"
        data-testid="changes-net-note"
      >
        {t("netNote")}
      </p>
    )

  const body = loadFailed ? (
    <div
      role="alert"
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
      data-testid="changes-error"
    >
      <p className="text-sm font-medium text-destructive">{t("loadError.title")}</p>
      <p className="max-w-md text-xs text-muted-foreground">
        {t("loadError.description", { error: ledger.error ?? "" })}
      </p>
      <Button type="button" size="sm" variant="outline" onClick={ledger.refresh}>
        {t("loadError.retry")}
      </Button>
    </div>
  ) : empty ? (
    <Empty className="min-h-0 flex-1 border-0" data-testid="changes-empty">
      <EmptyHeader>
        <EmptyTitle>{t("empty.title")}</EmptyTitle>
        <EmptyDescription>{t("empty.description")}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  ) : view === "files" ? (
    <LedgerFilesView
      scope={{
        taskIds: fileTaskIds,
        ...(source.kind === "turn" ? { runIds: runs.map((run) => run.runId) } : {}),
        ...(activeOrigin ? { origin: activeOrigin } : {}),
      }}
      layout={layout}
      revision={revision}
    />
  ) : view === "activity" ? (
    <LedgerActivityView
      runIds={runs.map((run) => run.runId)}
      layout={layout}
      revision={revision}
      {...(activeOrigin ? { origin: activeOrigin } : {})}
    />
  ) : (
    <SnapshotReview
      key={`${JSON.stringify(selection)}:${chosen?.id ?? ""}`}
      rootPath={rootPath}
      selection={selection}
      focusPath={focusPath}
      stacked={stacked}
      touch={touch}
      header={null}
      onSendToChat={sendToChat}
      onOpenInEditor={openInWorkspace}
      fileActions={fileActions}
      hunkActions={hunkActions}
      revision={`${revision}:${runsKey}`}
    />
  )

  return (
    <div
      ref={rootRef}
      className="flex h-full min-h-0 min-w-0 flex-col"
      data-testid="conversation-changes-panel"
      data-source={source.kind}
      data-view={view}
    >
      {toolbar}
      {changesetLine}
      {ledger.error && !loadFailed ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
          data-testid="changes-partial-error"
        >
          <span className="min-w-0 truncate">
            {t("loadError.description", { error: ledger.error })}
          </span>
          <Button type="button" size="xs" variant="outline" onClick={ledger.refresh}>
            {t("loadError.retry")}
          </Button>
        </div>
      ) : null}
      {empty || loadFailed ? null : runRows}
      <div className="flex min-h-0 flex-1 flex-col">{body}</div>
      {dialog}
    </div>
  )
}

function fromDestination(destination: DockChangesDestination) {
  return {
    id: destination.id,
    source: destination.source ?? null,
    focusPath: destination.relPath ?? null,
    focusRoot: destination.rootPath ?? null,
  }
}
