"use client"

/**
 * Retry a run from any run surface: the history list, a run's detail and the
 * dead-letter panel. One toast follows the new run from its admission to where
 * it got, and opens it from the first moment there is one to open.
 */

import { useCallback, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { workflowRunHref } from "@/lib/workflow/runs/run-href"
import { classifyRunResultFeedback } from "@/lib/workflow/runs/run-progress-toast"
import { retryWorkflowRun } from "@/lib/workflow/runtime/execution-authority"
import type {
  WorkflowRetryMode,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

import { startRefusalOf } from "./start-refusal"

export interface RetryRunRequest {
  mode: WorkflowRetryMode
  /** Where a `failed-step` retry continues; the step the run failed at when left out. */
  startStepId?: string
  /** The new run exists and is reserved; it may still be waiting for its turn. */
  onAdmitted?: (runId: string) => void
}

export interface RetryRun {
  /** The run whose retry has not come to rest. */
  busyRunId: string | null
  retry: (run: Pick<WorkflowRunRow, "id" | "workflowId">, request: RetryRunRequest) => Promise<void>
}

export function useRetryRun(operatedBy: string): RetryRun {
  const t = useTranslations("workflows.runs.detail")
  const tToast = useTranslations("workflows.canvasToast")
  const tRefused = useTranslations("workflows.runs.startRefused")
  const router = useRouter()
  const [busyRunId, setBusyRunId] = useState<string | null>(null)
  // The state drives the buttons; the ref refuses a second retry in the same tick.
  const busy = useRef(false)

  const retry = useCallback<RetryRun["retry"]>(
    async function retry(run, { mode, startStepId, onAdmitted }) {
      if (busy.current) return
      busy.current = true
      setBusyRunId(run.id)
      const id = toast.loading(t("rerunning"))
      const open = (runId: string) => ({
        label: tToast("openRun"),
        onClick: () => router.push(workflowRunHref(run.workflowId, runId)),
      })
      let refused = false
      try {
        const { runId, result } = await retryWorkflowRun({
          runId: run.id,
          mode,
          operatedBy,
          ...(startStepId ? { startStepId } : {}),
          onAdmitted: (admitted) => {
            toast.loading(t("rerunning"), { id, action: open(admitted) })
            onAdmitted?.(admitted)
          },
        })
        const { tone, key } = classifyRunResultFeedback(result.status)
        const detail = result.status === "succeeded" ? undefined : result.error?.message
        toast[tone](detail ? `${tToast(key)}: ${detail}` : tToast(key), {
          id,
          action: open(runId),
        })
      } catch (error) {
        const refusal = startRefusalOf(error)
        refused = refusal !== null
        toast.error(
          refusal
            ? tRefused(refusal.key, refusal.params)
            : error instanceof Error
              ? error.message
              : String(error),
          {
            id,
            // Running it all repeats every action, so it stays the user's choice.
            ...(refused
              ? {
                  action: {
                    label: tRefused("runAll"),
                    onClick: () => void retry(run, { mode: "original-version", onAdmitted }),
                  },
                }
              : {}),
          }
        )
      } finally {
        busy.current = false
        setBusyRunId(null)
      }
    },
    [operatedBy, router, t, tRefused, tToast]
  )

  return { busyRunId, retry }
}
