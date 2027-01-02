"use client"

/**
 * The phone library's Run — the list's Run button, its swipe action, the
 * pinned cards and the row actions sheet all start a run through here, so
 * they say the same thing about it.
 *
 * `runWorkflowFromLibrary` decides what a Run is on this phone (queued to the
 * paired Host, or run here on a standalone phone) and asks for the start inputs
 * a workflow declares (`RunInputsHost` shows the form); this hook only says
 * what came of it.
 */

import { useCallback } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  useLibraryRunProblem,
  useLibraryRunReport,
} from "@/components/workflow/library/use-library-run-report"
import { impact } from "@/lib/capacitor/haptics"
import {
  runWorkflowFromLibrary,
  type LibraryRunOutcome,
  type LibraryRunTarget,
} from "@/lib/workflow/remote/library-run"

export function useLibraryRun(): (workflow: LibraryRunTarget) => Promise<LibraryRunOutcome | null> {
  const t = useTranslations("workflows.libraryRun")
  const problemOf = useLibraryRunProblem()
  const report = useLibraryRunReport()
  return useCallback(
    async (workflow: LibraryRunTarget) => {
      try {
        const outcome = await runWorkflowFromLibrary(workflow)
        const problem = problemOf(workflow.name, outcome)
        if (problem) {
          if (outcome.status === "refused") toast.error(problem)
          else toast.warning(problem)
          return outcome
        }
        if (outcome.status === "queued" || outcome.status === "started") void impact("light")
        report(workflow.name, outcome)
        return outcome
      } catch (err) {
        toast.error(t("failed", { message: err instanceof Error ? err.message : String(err) }))
        return null
      }
    },
    [problemOf, report, t]
  )
}
