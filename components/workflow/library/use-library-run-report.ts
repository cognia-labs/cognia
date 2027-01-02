"use client"

/**
 * What a library says about the run somebody asked for: the phone's lists and
 * the desktop's run dialog use the same words, because both start it through
 * `lib/workflow/remote/library-run.ts`.
 */

import { useCallback } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import type { LibraryRunOutcome } from "@/lib/workflow/remote/library-run"
import { workflowRunHref } from "@/lib/workflow/runs/run-href"

/** Why nothing started, or undefined when something did or nobody has to be told. */
export type LibraryRunProblem = (name: string, outcome: LibraryRunOutcome) => string | undefined

export function useLibraryRunProblem(): LibraryRunProblem {
  const t = useTranslations("workflows.libraryRun")
  const tPlaybook = useTranslations("workflows.playbook")
  return useCallback(
    (name, outcome) => {
      switch (outcome.status) {
        case "not-published":
          return t("notPublished", { name })
        case "changed":
          return t("changed", { name })
        case "missing":
          return t("missing", { name })
        case "source-unavailable":
          return tPlaybook("notRunnable", { skillId: outcome.skillId })
        case "dormant":
          return tPlaybook("dormantNotRunnable", { count: outcome.count })
        case "refused":
          return t("refused", { name, detail: outcome.detail })
        default:
          return undefined
      }
    },
    [t, tPlaybook]
  )
}

/** Say that the run was accepted, and where it is. */
export function useLibraryRunReport(): (name: string, outcome: LibraryRunOutcome) => void {
  const t = useTranslations("workflows.libraryRun")
  const router = useRouter()
  return useCallback(
    (name, outcome) => {
      if (outcome.status === "queued") toast.success(t("queued", { name }))
      // A run still waiting for the Host is not joined by a second one:
      // each tap used to queue another, and all of them fired on reconnect.
      if (outcome.status === "already-queued") toast.message(t("alreadyQueued", { name }))
      if (outcome.status === "handed-off") {
        toast.success(t("handedOff", { name, target: outcome.targetRef }))
      }
      if (outcome.status === "started") {
        const href = workflowRunHref(outcome.workflowId, outcome.runId)
        toast.success(t(outcome.waiting ? "waiting" : "started", { name }), {
          action: { label: t("openRun"), onClick: () => router.push(href) },
        })
      }
    },
    [router, t]
  )
}
