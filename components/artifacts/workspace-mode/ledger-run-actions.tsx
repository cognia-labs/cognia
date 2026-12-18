"use client"

/**
 * One ledger run's state and what can be done to it as a whole, in the
 * Conversation changes tab (ADR-0267): Undo an applied run, Apply one that
 * ran in isolation and is not applied yet, settle a conflict, and the run's
 * housekeeping (pin its task, export its manifest, upload a file into it).
 *
 * Every write names the run's origin, so a run recorded on another Host is
 * written there and never into this Host's copy of the same path. Undo asks
 * first, and says how many of the files are the user's own or unattributed,
 * because undoing a run puts those back too.
 */

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  DownloadIcon,
  MoreHorizontalIcon,
  PinIcon,
  PinOffIcon,
  Undo2Icon,
  UploadIcon,
} from "lucide-react"

import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Spinner } from "@/components/ui/spinner"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  applyTaskWorkspace,
  exportTaskResourceManifest,
  getTaskWorkspace,
  pinTaskWorkspace,
  resolveTaskWorkspaceConflict,
  undoTaskWorkspace,
  uploadTaskResource,
} from "@/lib/task-workspace/client"
import { undoUnavailableKey } from "@/lib/task-workspace/irreversible-reason"
import {
  appliedFilesOfPatch,
  buildUndoSelectionArgs,
  defaultUndoSelectionPaths,
  hasAppliedPatchChanges,
  hasUnappliedPatchChanges,
} from "@/lib/task-workspace/run-changes"
import type {
  ApplyOutcome,
  ConflictOperation,
  PatchSelection,
  PatchSet,
  TaskWorkspaceOrigin,
} from "@/lib/task-workspace/types"
import { cn } from "@/lib/utils"

/** The run this row acts on, with the root it wrote into. */
export interface LedgerRunRef {
  runId: string
  taskId?: string
  workspaceRoot: string
  origin?: TaskWorkspaceOrigin
}

/** The ledger refuses an apply it cannot keep the inverse of, until asked again. */
export const LEDGER_CAPACITY_REFUSAL = "task workspace ledger capacity exceeded:"

export function isCapacityRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes(LEDGER_CAPACITY_REFUSAL)
}

/**
 * Apply `selection` (every file when empty) of a run. When the ledger is too
 * full to keep the inverse, ask once (`confirmIrreversible`) and apply without
 * it only on a yes; `null` means the person declined.
 */
export async function applyLedgerSelection(
  run: LedgerRunRef,
  selection: PatchSelection[],
  confirmIrreversible: () => Promise<boolean>
): Promise<ApplyOutcome | null> {
  try {
    return await applyTaskWorkspace(run.runId, selection, false, run.origin)
  } catch (error) {
    if (!isCapacityRefusal(error)) throw error
    if (!(await confirmIrreversible())) return null
    return applyTaskWorkspace(run.runId, selection, true, run.origin)
  }
}

/** What a patch's state allows a person to do to the run as a whole. */
export function ledgerRunOperations(patch: PatchSet | null): {
  undo: boolean
  apply: boolean
  reapply: boolean
  applyRemaining: boolean
  resolve: boolean
  conflictOperation: ConflictOperation
} {
  if (!patch) {
    return {
      undo: false,
      apply: false,
      reapply: false,
      applyRemaining: false,
      resolve: false,
      conflictOperation: "apply",
    }
  }
  const canApply = hasUnappliedPatchChanges(patch)
  return {
    undo: hasAppliedPatchChanges(patch),
    apply: canApply,
    reapply: patch.state === "reverted",
    applyRemaining: patch.state === "applied" && canApply,
    resolve: patch.state === "conflict",
    conflictOperation: patch.conflictOperation ?? "apply",
  }
}

export interface LedgerRunActionsProps {
  run: LedgerRunRef
  patch: PatchSet | null
  /** Show the run's root: a turn spans several, so each row names its own. */
  showRoot?: boolean
  /** The ledger changed: the host re-reads the patch and the file list. */
  onChanged: () => void
  density?: "compact" | "touch"
}

export function LedgerRunActions({
  run,
  patch,
  showRoot = false,
  onChanged,
  density = "compact",
}: LedgerRunActionsProps) {
  const t = useTranslations("artifacts.workspace.taskResources")
  const tChanges = useTranslations("artifacts.workspace.changes")
  const tCommon = useTranslations("common")
  const { confirm, dialog } = useConfirmDialog()
  const [busy, setBusy] = useState(false)
  const [pinned, setPinned] = useState<boolean | null>(null)
  const [undoDialogOpen, setUndoDialogOpen] = useState(false)
  const [undoSelected, setUndoSelected] = useState<string[]>([])
  const fileInput = useRef<HTMLInputElement>(null)
  const upload = useRef<AbortController | null>(null)
  const operations = ledgerRunOperations(patch)
  const undoBlocked = undoUnavailableKey(patch)
  const touch = density === "touch"

  const originKind = run.origin?.kind
  const originHostId = run.origin?.kind === "remote" ? run.origin.hostId : undefined
  const originLocalAccountId = run.origin?.kind === "remote" ? run.origin.accountId : undefined
  const origin = useMemo<TaskWorkspaceOrigin | undefined>(() => {
    if (originKind === "local") return { kind: "local" }
    if (originKind === "remote" && originHostId !== undefined) {
      return originLocalAccountId === undefined
        ? { kind: "remote", hostId: originHostId }
        : { kind: "remote", hostId: originHostId, accountId: originLocalAccountId }
    }
    return undefined
  }, [originKind, originHostId, originLocalAccountId])

  useEffect(() => {
    if (!run.taskId) return
    let cancelled = false
    void getTaskWorkspace(run.taskId, origin)
      .then((task) => {
        if (!cancelled) setPinned(task?.pinned ?? null)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [run.taskId, origin])
  useEffect(() => () => upload.current?.abort(), [])

  const report = (outcome: ApplyOutcome, success: string) => {
    if (outcome.state === "conflict") {
      toast.error(tChanges("conflicted", { count: outcome.conflicts.length }), {
        description: outcome.conflicts.map((conflict) => conflict.path).join("\n"),
      })
    } else toast.success(success)
  }

  const perform = async (work: () => Promise<void>) => {
    setBusy(true)
    try {
      await work()
    } catch (error) {
      toast.error(tChanges("operationFailed", { error: messageOf(error) }))
    } finally {
      setBusy(false)
      onChanged()
    }
  }

  const apply = () =>
    perform(async () => {
      const outcome = await applyLedgerSelection(run, [], () =>
        confirm({
          title: t("irreversibleApplyConfirmTitle"),
          description: t("irreversibleApplyConfirm"),
          confirmLabel: t("irreversibleApplyConfirmAction"),
          destructive: true,
          testid: "ledger-irreversible-apply-confirm",
        })
      )
      if (outcome) report(outcome, tChanges("applied", { count: patch?.files.length ?? 0 }))
    })

  const undoCandidates = useMemo(() => (patch ? appliedFilesOfPatch(patch) : []), [patch])
  const selectedUndoPaths = useMemo(
    () =>
      undoCandidates.filter((file) => undoSelected.includes(file.path)).map((file) => file.path),
    [undoCandidates, undoSelected]
  )

  const openUndoDialog = () => {
    if (!patch) return
    setUndoSelected(defaultUndoSelectionPaths(undoCandidates))
    setUndoDialogOpen(true)
  }

  const toggleUndoPath = (path: string, checked: boolean) => {
    setUndoSelected((prev) => {
      if (checked) return prev.includes(path) ? prev : [...prev, path]
      return prev.filter((item) => item !== path)
    })
  }

  const confirmUndo = async () => {
    if (!patch || selectedUndoPaths.length === 0) return
    setUndoDialogOpen(false)
    const selection = buildUndoSelectionArgs(undoCandidates, selectedUndoPaths)
    await perform(async () => {
      const outcome = selection
        ? await undoTaskWorkspace(run.runId, run.origin, selection)
        : await undoTaskWorkspace(run.runId, run.origin)
      report(outcome, tChanges("undone", { count: selectedUndoPaths.length }))
    })
  }

  const resolve = (resolution: "retryMerge" | "applyTask" | "keepCurrent") =>
    perform(async () => {
      const conflictSelection = patch?.conflictSelection ?? []
      report(
        await (patch?.conflictOperation
          ? resolveTaskWorkspaceConflict(
              run.runId,
              resolution,
              conflictSelection,
              false,
              run.origin,
              patch.conflictOperation
            )
          : resolveTaskWorkspaceConflict(
              run.runId,
              resolution,
              conflictSelection,
              false,
              run.origin
            )),
        tChanges("resolved")
      )
    })

  const togglePin = () => {
    if (!run.taskId || pinned === null) return
    void pinTaskWorkspace(run.taskId, !pinned, run.origin)
      .then((task) => setPinned(task.pinned))
      .catch((error: unknown) =>
        toast.error(tChanges("operationFailed", { error: messageOf(error) }))
      )
  }

  const exportManifest = () => {
    if (!run.taskId) return
    const taskId = run.taskId
    void perform(async () => {
      const manifest = await exportTaskResourceManifest(taskId, run.runId, run.origin)
      const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" })
      const url = URL.createObjectURL(blob)
      try {
        const anchor = document.createElement("a")
        anchor.href = url
        anchor.download = `cognia-task-resources-${taskId.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`
        anchor.click()
      } finally {
        URL.revokeObjectURL(url)
      }
    })
  }

  const uploadFile = (file: File) => {
    upload.current?.abort()
    const controller = new AbortController()
    upload.current = controller
    void perform(async () => {
      await uploadTaskResource(run.runId, file.name, file, false, controller.signal, run.origin)
    })
  }

  const stateLabel = patch ? tChanges(`state.${patch.state}`) : tChanges("state.unknown")
  const button = cn("gap-1", touch ? "h-9" : "h-7 px-2 text-xs")

  return (
    <div
      className={cn("flex min-w-0 flex-wrap items-center gap-1.5", touch && "gap-2")}
      data-testid="ledger-run-actions"
      data-state={patch?.state ?? "unknown"}
    >
      {showRoot ? (
        <span
          className="min-w-0 max-w-[16rem] truncate font-mono text-[11px] text-muted-foreground"
          title={run.workspaceRoot}
        >
          {run.workspaceRoot}
        </span>
      ) : null}
      <Badge variant="outline" className="h-5 px-1.5 text-[10px]" data-testid="ledger-run-state">
        {stateLabel}
      </Badge>
      {busy ? <Spinner className="size-3.5 text-muted-foreground" /> : null}
      {operations.undo ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={button}
          disabled={busy || undoBlocked !== null}
          title={undoBlocked ? t(undoBlocked) : undefined}
          onClick={openUndoDialog}
          data-testid="ledger-run-undo"
        >
          <Undo2Icon className="size-3.5" />
          {tChanges("undoRun")}
        </Button>
      ) : null}
      {operations.apply ? (
        <Button
          type="button"
          size="sm"
          className={button}
          disabled={busy}
          onClick={() => void apply()}
          data-testid="ledger-run-apply"
        >
          {operations.reapply
            ? tChanges("reapplyAll")
            : operations.applyRemaining
              ? tChanges("applyRemaining")
              : t("applyAll")}
        </Button>
      ) : null}
      {operations.resolve ? (
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={button}
            disabled={busy}
            onClick={() => void resolve("retryMerge")}
            data-testid="ledger-run-retry-merge"
          >
            {tChanges("retryMerge")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            className={button}
            disabled={busy}
            onClick={() => void resolve("applyTask")}
            data-testid="ledger-run-apply-task"
          >
            {operations.conflictOperation === "undo"
              ? tChanges("forceRevert")
              : t("conflictApplyTask")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={button}
            disabled={busy}
            onClick={() => void resolve("keepCurrent")}
            data-testid="ledger-run-keep-current"
          >
            {t("conflictKeepCurrent")}
          </Button>
        </>
      ) : null}
      {undoBlocked && operations.undo ? (
        <span className="text-[11px] text-muted-foreground" data-testid="ledger-run-undo-blocked">
          {t(undoBlocked)}
        </span>
      ) : null}
      <input
        ref={fileInput}
        type="file"
        className="hidden"
        data-testid="ledger-run-upload-input"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ""
          if (file) uploadFile(file)
        }}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className={touch ? "size-9" : "size-7"}
            aria-label={t("moreActions")}
            data-testid="ledger-run-more"
          >
            <MoreHorizontalIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-48">
          <DropdownMenuItem onSelect={() => fileInput.current?.click()} disabled={busy}>
            <UploadIcon className="size-4" />
            {t("upload")}
          </DropdownMenuItem>
          {run.taskId ? (
            <>
              <DropdownMenuItem onSelect={togglePin} disabled={pinned === null}>
                {pinned ? <PinOffIcon className="size-4" /> : <PinIcon className="size-4" />}
                {pinned ? t("unpin") : t("pin")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={exportManifest} disabled={busy}>
                <DownloadIcon className="size-4" />
                {t("exportManifest")}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {dialog}
      <AlertDialog open={undoDialogOpen} onOpenChange={setUndoDialogOpen}>
        <AlertDialogContent data-testid="ledger-undo-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>{tChanges("undoConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {[
                tChanges("undoConfirmDescription", { count: undoCandidates.length }),
                undoCandidates.some((file) => file.origin === "user")
                  ? tChanges("undoUserFiles", {
                      count: undoCandidates.filter((file) => file.origin === "user").length,
                    })
                  : "",
                undoCandidates.some((file) => (file.origin ?? "unknown") === "unknown")
                  ? tChanges("undoUnattributedFiles", {
                      count: undoCandidates.filter(
                        (file) => (file.origin ?? "unknown") === "unknown"
                      ).length,
                    })
                  : "",
              ]
                .filter(Boolean)
                .join(" ")}
            </AlertDialogDescription>
            <ul
              className="max-h-48 space-y-1.5 overflow-y-auto py-1 font-mono text-xs text-muted-foreground"
              aria-label={tChanges("undoSelectFiles")}
            >
              {undoCandidates.map((file) => {
                const origin = file.origin ?? "unknown"
                const checked = undoSelected.includes(file.path)
                const originLabel =
                  origin === "agent"
                    ? tChanges("undoOriginAgent")
                    : origin === "user"
                      ? tChanges("undoOriginUser")
                      : tChanges("undoOriginUnknown")
                return (
                  <li key={file.path} className="flex items-start gap-2">
                    <Checkbox
                      checked={checked}
                      onCheckedChange={(value) => toggleUndoPath(file.path, value === true)}
                      aria-label={file.path}
                      data-testid={`ledger-undo-file-${file.path}`}
                      className="mt-0.5"
                    />
                    <span className="min-w-0 flex-1 break-all text-foreground">{file.path}</span>
                    {origin !== "agent" ? (
                      <Badge variant="outline" className="shrink-0 font-sans text-[10px]">
                        {originLabel}
                      </Badge>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={selectedUndoPaths.length === 0}
              onClick={() => void confirmUndo()}
            >
              {tChanges("undoConfirmAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
