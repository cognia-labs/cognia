"use client"

/**
 * An editor's runs: its Run button, and the store's "Run from here" and "Run
 * only this step" requests that menus, toolbars and the inspector make.
 *
 * Both editors run through this hook, so both run the same thing: a preview of
 * what is on screen, on the Host's saved copy when this client is paired and
 * in this process otherwise (`startEditorPreviewRun`). What happens with a run
 * that started is up to the shell: `onStarted`.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { persistEditorWorkflow } from "@/lib/workflow/editor/persist-workflow"
import type { EditorStore } from "@/lib/workflow/editor/store"
import {
  startEditorPreviewRun,
  type EditorPreviewOutcome,
  type EditorPreviewRequest,
} from "@/lib/workflow/remote/editor-preview-run"
import type { AskRunInputs } from "./run-inputs"
import { useUpstreamConfirm } from "./upstream-confirm"

export type StartedPreview = Extract<EditorPreviewOutcome, { status: "started" }>

export interface UsePreviewRunOptions {
  /** Asks for the workflow's start inputs. */
  askInputs: AskRunInputs
  /** Blocking diagnostics stopped the run; show where they are. */
  onBlocked?: () => void
  /** The run exists. The editor counts as running until this settles. */
  onStarted: (run: StartedPreview) => void | Promise<void>
}

export interface PreviewRun {
  running: boolean
  run: (request: EditorPreviewRequest) => Promise<void>
  /** What a run has to ask. The shell renders it. */
  dialog: ReactNode
}

export function usePreviewRun(store: EditorStore, options: UsePreviewRunOptions): PreviewRun {
  const t = useTranslations("workflows.previewRun")
  const tToast = useTranslations("workflows.canvasToast")
  const tDiag = useTranslations("workflows.diagnostics")
  const { confirm: confirmUpstream, dialog } = useUpstreamConfirm(store)
  const [running, setRunning] = useState(false)
  // The state drives the button; the ref refuses a second run started in the
  // same tick, before React has re-rendered with `running`.
  const runningRef = useRef(false)
  const optionsRef = useRef(options)
  useEffect(() => {
    optionsRef.current = options
  }, [options])

  const run = useCallback(
    async (request: EditorPreviewRequest) => {
      if (runningRef.current) return
      runningRef.current = true
      setRunning(true)
      try {
        const outcome = await startEditorPreviewRun(store, request, {
          askInputs: optionsRef.current.askInputs,
          confirmUpstream,
          persist: async (editor) => {
            const saved = await persistEditorWorkflow(editor)
            if (saved.triggerRegistration && !saved.triggerRegistration.ok) {
              toast.error(tToast("triggerRegistrationFailed"))
            }
            return saved
          },
        })
        switch (outcome.status) {
          case "cancelled":
            return
          case "blocked":
            toast.error(tDiag("blockedRunTitle"), {
              description: tDiag("blockedRunSummary", { count: outcome.errorCount }),
            })
            store.getState().requestProblemsPanel()
            optionsRef.current.onBlocked?.()
            return
          case "host-pending":
            toast.message(t("hostPending"))
            return
          case "refused":
            toast.error(
              outcome.reason === "host_write_refused"
                ? t("saveRefused", { detail: outcome.detail })
                : outcome.reason === "draft_changed"
                  ? t("changedOnHost")
                  : t("refused", { detail: outcome.detail })
            )
            return
          case "started":
            if (outcome.editedSinceSave) toast.message(t("editedSinceSave"))
            if (outcome.warningCount > 0) {
              toast.warning(tDiag("runWithWarnings", { count: outcome.warningCount }))
            }
            await optionsRef.current.onStarted(outcome)
        }
      } catch (err) {
        toast.error(t("failed", { message: err instanceof Error ? err.message : String(err) }))
      } finally {
        runningRef.current = false
        setRunning(false)
      }
    },
    [store, confirmUpstream, t, tToast, tDiag]
  )

  // Each request is cleared before it runs, so the slot is free for the next
  // one; a request made while a run is starting is dropped.
  const requestedRunFromStepId = store((s) => s.requestedRunFromStepId)
  useEffect(() => {
    if (!requestedRunFromStepId) return
    store.getState().clearRequestedRunFromStep()
    void run({ mode: "from-step", stepId: requestedRunFromStepId })
  }, [requestedRunFromStepId, store, run])

  const requestedRunSingleStepId = store((s) => s.requestedRunSingleStepId)
  useEffect(() => {
    if (!requestedRunSingleStepId) return
    store.getState().clearRequestedRunSingleStep()
    void run({ mode: "single-step", stepId: requestedRunSingleStepId })
  }, [requestedRunSingleStepId, store, run])

  return { running, run, dialog }
}
