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
 * The admission of a retry records the new run on the failed one, which the
 * badge counts and links. Live-queried, so the new run appears in the history
 * list at once and a dismissed row drops out.
 */

import { useState } from "react"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { AlertTriangleIcon, PlayIcon, RotateCcwIcon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { acknowledgeRun, listDeadLetters } from "@/lib/db/workflows"
import { workflowRunHref } from "@/lib/workflow/runs/run-href"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { formatRunStartedAt } from "./format"
import { useRetryRun } from "./use-retry-run"

/** Failed runs shown at first, and how many each "show more" adds. */
const DEAD_LETTERS_PAGE = 10

export interface DeadLetterPanelProps {
  workflowId: string
}

export function DeadLetterPanel({ workflowId }: DeadLetterPanelProps) {
  const t = useTranslations("workflowEditor.runs.deadLetter")
  const [limit, setLimit] = useState(DEAD_LETTERS_PAGE)
  const page = useLiveQuery(() => listDeadLetters(workflowId, limit), [workflowId, limit])
  const { busyRunId, unavailable, retry } = useRetryRun("workflow-dead-letter")

  if (!page || page.total === 0) return null
  const { rows, total } = page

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
                {row.replayedByRunIds?.length ? (
                  <>
                    {" · "}
                    <Link
                      className="underline"
                      href={workflowRunHref(row.workflowId, row.replayedByRunIds.at(-1)!)}
                    >
                      {t("replayedBadge", { count: row.replayedByRunIds.length })}
                    </Link>
                  </>
                ) : null}
              </p>
            </div>
            <div className="mt-1.5 flex items-center gap-1">
              {row.error?.nodeId ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-[11px]"
                  disabled={busyRunId !== null || unavailable(row) !== undefined}
                  title={unavailable(row)}
                  onClick={() =>
                    void retry(row, { mode: "failed-step", startStepId: row.error!.nodeId! })
                  }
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
                disabled={busyRunId !== null || unavailable(row) !== undefined}
                title={unavailable(row)}
                onClick={() => void retry(row, { mode: "original-version" })}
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
