"use client"

/**
 * Dead-letter panel (run-fallback A3) — the recovery surface for terminally
 * failed runs. Lists the workflow's unacknowledged `status: "failed"` runs, the
 * newest first and a page at a time, and offers three reuse-backed actions:
 *
 *   • Replay      → Execution Authority against the original immutable version.
 *   • Resume      → Execution Authority from the failed step, reusing the
 *                   prior run's completed outputs and skipping side effects.
 *                   Only offered when the run failed at a step.
 *   • Dismiss     → `acknowledgeRun` — hide it from the queue.
 *
 * Replays link back via `markReplayed` so the panel can show "replayed ×N".
 * Live-queried, so a successful replay's new run appears in the history list
 * immediately and the dismissed/acknowledged row drops out.
 */

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { AlertTriangleIcon, PlayIcon, RotateCcwIcon, XIcon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { acknowledgeRun, listDeadLetters, markReplayed } from "@/lib/db/workflows"
import { retryWorkflowRun } from "@/lib/workflow/runtime/execution-authority"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { formatRunStartedAt } from "./format"
import { startRefusalOf } from "./start-refusal"

/** Failed runs shown at first, and how many each "show more" adds. */
const DEAD_LETTERS_PAGE = 10

export interface DeadLetterPanelProps {
  workflowId: string
}

export function DeadLetterPanel({ workflowId }: DeadLetterPanelProps) {
  const t = useTranslations("workflowEditor.runs.deadLetter")
  const tRefused = useTranslations("workflows.runs.startRefused")
  const [limit, setLimit] = useState(DEAD_LETTERS_PAGE)
  const page = useLiveQuery(() => listDeadLetters(workflowId, limit), [workflowId, limit])
  const [busyId, setBusyId] = useState<string | null>(null)

  if (!page || page.total === 0) return null
  const { rows, total } = page

  const replay = async (row: WorkflowRunRow) => {
    setBusyId(row.id)
    try {
      const result = await retryWorkflowRun({
        runId: row.id,
        mode: "original-version",
        operatedBy: "workflow-dead-letter",
      })
      await markReplayed(row.id, result.runId)
      toast.success(t("replayStarted"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const resume = async (row: WorkflowRunRow, startStepId: string) => {
    setBusyId(row.id)
    try {
      const result = await retryWorkflowRun({
        runId: row.id,
        mode: "failed-step",
        operatedBy: "workflow-dead-letter",
        startStepId,
      })
      await markReplayed(row.id, result.runId)
      toast.success(t("resumeStarted"))
    } catch (err) {
      const refusal = startRefusalOf(err)
      if (refusal) {
        toast.error(tRefused(refusal.key, refusal.params), {
          action: { label: tRefused("runAll"), onClick: () => void replay(row) },
        })
        return
      }
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const dismiss = async (row: WorkflowRunRow) => {
    await acknowledgeRun(row.id)
  }

  return (
    <section className="border-b bg-destructive/5" data-testid="dead-letter-panel">
      <div className="flex items-center gap-2 px-3 py-2">
        <AlertTriangleIcon className="size-3.5 text-destructive" aria-hidden="true" />
        <span className="flex-1 text-xs font-semibold uppercase tracking-wide text-destructive">
          {t("title", { count: total })}
        </span>
      </div>
      <ul className="divide-y divide-destructive/10">
        {rows.map((row) => (
          <li key={row.id} className="px-3 py-2" data-testid={`dead-letter-row-${row.id}`}>
            <div className="min-w-0">
              <p className="truncate text-xs text-foreground" title={row.error?.message}>
                {row.error?.message ?? t("unknownError")}
              </p>
              <p className="truncate text-[10px] text-muted-foreground">
                {formatRunStartedAt(row.startedAt)}
                {row.error?.nodeId ? ` · ${row.error.nodeId}` : ""}
                {row.replayCount ? ` · ${t("replayedBadge", { count: row.replayCount })}` : ""}
              </p>
            </div>
            <div className="mt-1.5 flex items-center gap-1">
              {row.error?.nodeId ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-[11px]"
                  disabled={busyId === row.id}
                  onClick={() => void resume(row, row.error!.nodeId!)}
                  data-testid={`dead-letter-resume-${row.id}`}
                >
                  <RotateCcwIcon className="mr-1 size-3" aria-hidden="true" />
                  {t("resume")}
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                disabled={busyId === row.id}
                onClick={() => void replay(row)}
                data-testid={`dead-letter-replay-${row.id}`}
              >
                <PlayIcon className="mr-1 size-3" aria-hidden="true" />
                {t("replay")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="ml-auto h-6 px-2 text-[11px]"
                onClick={() => void dismiss(row)}
                data-testid={`dead-letter-dismiss-${row.id}`}
                aria-label={t("dismiss")}
              >
                <XIcon className="size-3" aria-hidden="true" />
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {total > rows.length ? (
        <div className="flex justify-center px-3 pb-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-[11px]"
            onClick={() => setLimit(rows.length + DEAD_LETTERS_PAGE)}
            data-testid="dead-letter-show-more"
          >
            {t("showMore", { count: total - rows.length })}
          </Button>
        </div>
      ) : null}
    </section>
  )
}
