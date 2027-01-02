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

import { runAgainBlock } from "@/lib/workflow/runs/run-again"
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
  /** The person checked what a step that may have done its work did. */
  afterCheck?: boolean
  /** The new run exists and is reserved; it may still be waiting for its turn. */
  onAdmitted?: (runId: string) => void
}

export interface RetryRun {
  /** The run whose retry has not come to rest. */
  busyRunId: string | null
  /** Why a run cannot be run again here, for its disabled buttons. */
  unavailable: (run: Pick<WorkflowRunRow, "executionBinding">) => string | undefined
  retry: (run: RetriedRun, request: RetryRunRequest) => Promise<void>
}

type RetriedRun = Pick<WorkflowRunRow, "id" | "workflowId" | "executionBinding">

export function useRetryRun(operatedBy: string): RetryRun {
  const t = useTranslations("workflows.runs.detail")
  const tToast = useTranslations("workflows.canvasToast")
  const tRefused = useTranslations("workflows.runs.startRefused")
  const router = useRouter()
  const [busyRunId, setBusyRunId] = useState<string | null>(null)
  // The state drives the buttons; the ref refuses a second retry in the same tick.
  const busy = useRef(false)

  const unavailable = useCallback<RetryRun["unavailable"]>(
    (run) => {
      const block = runAgainBlock(run)
      return block && t(block === "onHost" ? "retryOnHostOnly" : "formalRetryUnavailable")
    },
    [t]
  )

  const retry = useCallback<RetryRun["retry"]>(
    async function retry(run, request) {
      const { mode, startStepId, afterCheck, onAdmitted } = request
      if (busy.current) return
      const reason = unavailable(run)
      if (reason) {
        toast.error(reason)
        return
      }
      busy.current = true
      setBusyRunId(run.id)
      const id = toast.loading(t("rerunning"))
      const open = (runId: string) => ({
        label: tToast("openRun"),
        onClick: () => router.push(workflowRunHref(run.workflowId, runId)),
      })
      try {
        const { runId, result } = await retryWorkflowRun({
          runId: run.id,
          mode,
          operatedBy,
          ...(startStepId ? { startStepId } : {}),
          ...(afterCheck ? { afterCheck } : {}),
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
        toast.error(
          refusal
            ? tRefused(refusal.key, refusal.params)
            : error instanceof Error
              ? error.message
              : String(error),
          {
            id,
            ...(refusal
              ? {
                  action: {
                    label: tRefused(refusal.instead.key),
                    onClick: () => void retry(run, { ...request, ...refusal.instead.request }),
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
    [operatedBy, router, t, tRefused, tToast, unavailable]
  )

  return { busyRunId, unavailable, retry }
}
