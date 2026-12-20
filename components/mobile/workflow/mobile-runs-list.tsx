"use client"

/**
 * Mobile runs list for a single workflow. The desktop `RunList` renders a
 * wide `<Table>` that horizontal-scrolls on a phone; on mobile we reuse the
 * existing `RunVerticalGantt` (a touch-friendly vertical run list) inside the
 * standard mobile sub-page shell, with lightweight status filter chips and a
 * "clear history" action layered on top (sharing the same delete primitive +
 * filter logic as the desktop surface).
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import { toast } from "sonner"
import { Trash2Icon } from "lucide-react"

import { SubPageShell } from "@/components/mobile/me/sub-page-shell"
import { Button } from "@/components/ui/button"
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
import { cn } from "@/lib/utils"
import { clearTerminalRunsForWorkflow, queryWorkflowRunListPage } from "@/lib/db/workflows"
import { transport } from "@/lib/tauri/transport-instance"
import { DEFAULT_RUN_FILTERS } from "@/lib/workflow/runs/run-list-filter"
import type { RunStatus, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

import { RunVerticalGantt } from "./run-vertical-gantt"

export interface MobileRunsListProps {
  workflowId: string
}

const MOBILE_PAGE_SIZE = 50
const STATUS_CHIPS: (RunStatus | "all")[] = ["all", "succeeded", "failed", "running"]

export function MobileRunsList({ workflowId }: MobileRunsListProps) {
  const t = useTranslations("mobile.workflow")
  const tList = useTranslations("workflows.runs.list")
  const tStatus = useTranslations("workflows.runs.status")
  const [status, setStatus] = useState<RunStatus | "all">("all")
  // Bind destructive confirmations to the workflow that opened them so route
  // prop changes never clear or cancel a different workflow's runs (ADV-08).
  const [clearTargetWorkflowId, setClearTargetWorkflowId] = useState<string | null>(null)
  const [cancelState, setCancelState] = useState<{
    workflowId: string
    run: WorkflowRunRow
  } | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [limitState, setLimitState] = useState<{ workflowId: string; count: number }>({
    workflowId,
    count: MOBILE_PAGE_SIZE,
  })
  // Pin "now" at mount so the date-window boundary stays stable across renders.
  const [now] = useState(() => Date.now())

  const limit = limitState.workflowId === workflowId ? limitState.count : MOBILE_PAGE_SIZE
  const clearDialogOpen = clearTargetWorkflowId === workflowId
  const cancelTarget = cancelState?.workflowId === workflowId ? cancelState.run : null

  // Scoped to `workflowId` via `[workflowId+startedAt]` instead of reading
  // every run in the account and filtering in JS (ADV-12).
  const page = useLiveQuery(
    () =>
      queryWorkflowRunListPage({
        workflowId,
        filters: { ...DEFAULT_RUN_FILTERS, status },
        now,
        limit,
      }),
    [workflowId, status, now, limit]
  )
  const runs = page?.visible ?? []
  const totalForWorkflow = page?.totalForWorkflow ?? 0
  const matchedTotal = page?.matchedTotal ?? 0

  // Remote-cancel an in-flight run on the desktop. The run row's status
  // flips via the normal sync-down of `workflowRuns`, so no local mutation.
  const handleCancelRun = async () => {
    const run = cancelTarget
    setCancelState(null)
    if (!run) return
    setCancelling(true)
    try {
      const result = (await transport.call("workflow_cancel_run", { runId: run.id })) as {
        cancelled?: boolean
      } | null
      if (result?.cancelled) {
        toast.success(t("cancelRunSuccess"))
      } else {
        toast.error(t("cancelRunFailed"))
      }
    } catch {
      // Desktop unreachable — the list keeps rendering the last-synced rows.
      toast.error(t("cancelRunFailed"))
    } finally {
      setCancelling(false)
    }
  }

  const handleClear = async () => {
    const targetWorkflowId = clearTargetWorkflowId
    setClearTargetWorkflowId(null)
    if (!targetWorkflowId || targetWorkflowId !== workflowId) return
    try {
      const outcome = await clearTerminalRunsForWorkflow(targetWorkflowId)
      if (outcome.deletedCount === 0 && outcome.skippedActiveCount > 0) {
        toast.error(tList("activeRunDeleteBlocked"))
      } else if (outcome.skippedActiveCount > 0) {
        toast.success(tList("activeRunsKept", { count: outcome.skippedActiveCount }))
      } else {
        toast.success(tList("deleteSuccess"))
      }
    } catch {
      toast.error(tList("deleteFailed"))
    }
  }

  return (
    <SubPageShell
      title={t("runsHeader")}
      backAria={t("runsBackAria")}
      backHref={`/workflows/editor?id=${encodeURIComponent(workflowId)}`}
      testid="mobile-runs-list"
    >
      <div className="mb-3 flex items-center gap-1.5 overflow-x-auto">
        {STATUS_CHIPS.map((s) => (
          <Button
            key={s}
            size="sm"
            variant={status === s ? "default" : "outline"}
            className={cn("h-7 shrink-0 rounded-pill px-3 text-xs")}
            onClick={() => setStatus(s)}
            data-testid={`mobile-runs-filter-${s}`}
          >
            {s === "all" ? tList("filter.allStatuses") : tStatus(s)}
          </Button>
        ))}
        {totalForWorkflow > 0 ? (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto h-7 shrink-0 px-2 text-xs text-destructive"
            onClick={() => setClearTargetWorkflowId(workflowId)}
            data-testid="mobile-runs-clear"
          >
            <Trash2Icon className="size-3.5" />
          </Button>
        ) : null}
      </div>

      <RunVerticalGantt
        runs={runs}
        onCancelRun={cancelling ? undefined : (run) => setCancelState({ workflowId, run })}
        // The Gantt takes a className rather than children, so the tier is
        // set through the same attribute `Surface` writes instead of wrapping
        // it in one and giving the chart a second box to size against.
        data-surface-layer="raised"
        className="rounded-control border border-border bg-[var(--surface-bg)]"
      />

      {matchedTotal > runs.length ? (
        <div className="mt-3 flex justify-center">
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              setLimitState((prev) => ({
                workflowId,
                count:
                  (prev.workflowId === workflowId ? prev.count : MOBILE_PAGE_SIZE) +
                  MOBILE_PAGE_SIZE,
              }))
            }
            data-testid="mobile-runs-load-more"
          >
            {tList("loadMore", { count: matchedTotal - runs.length })}
          </Button>
        </div>
      ) : null}

      <AlertDialog
        open={cancelTarget !== null}
        onOpenChange={(open) => {
          if (!open) setCancelState(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("cancelRunTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("cancelRunDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tList("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void handleCancelRun()}
              data-testid="mobile-runs-confirm-cancel-run"
            >
              {t("cancelRunConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={clearDialogOpen}
        onOpenChange={(open) => {
          if (!open) setClearTargetWorkflowId(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tList("clearHistory.title")}</AlertDialogTitle>
            <AlertDialogDescription>{tList("clearHistory.description")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tList("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={handleClear} data-testid="mobile-runs-confirm-clear">
              {tList("confirmDelete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SubPageShell>
  )
}
