"use client"

/**
 * Keeps the edits of an open workflow that are not saved, and gives them back.
 * Edits made on the workflow as it is stored are already in the editor when it
 * opens (`useWorkflowEditorStore`) and only need saying so. When the workflow
 * was saved since, using them replaces that version, so it is asked first.
 */

import { useEffect, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"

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
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import type { EditorStore } from "@/lib/workflow/editor/store"
import {
  continuesStored,
  discardEditorRecovery,
  keepUnsavedEdits,
  restoreUnsavedEdits,
  type WorkflowUnsavedEditsRow,
} from "@/lib/workflow/editor/unsaved-edits"

export function UnsavedEdits({
  store,
  edits,
}: {
  store: EditorStore
  /** What an earlier visit left unsaved. */
  edits?: WorkflowUnsavedEditsRow
}) {
  const t = useTranslations("workflows.unsavedEdits")
  const fmt = useFormatter()
  const [undecided, setUndecided] = useState(
    () => edits !== undefined && !continuesStored(edits, store.getState().savedWorkflow)
  )
  const time = edits
    ? fmt.dateTime(new Date(edits.updatedAt), { dateStyle: "medium", timeStyle: "short" })
    : ""

  useEffect(() => keepUnsavedEdits(store), [store])

  const sayRestored = useStableCallback(() => {
    if (!edits || undecided) return
    const id = `workflow-unsaved-edits:${edits.workflowId}`
    const { editRevision, savedWorkflow } = store.getState()
    let active = true
    const dismiss = () => {
      if (!active) return
      active = false
      unsubscribe()
      toast.dismiss(id)
    }
    const unsubscribe = store.subscribe((state) => {
      if (state.editRevision !== editRevision || state.savedWorkflow !== savedWorkflow) dismiss()
    })
    toast.info(t("restored", { time }), {
      id,
      action: {
        label: t("discard"),
        onClick: () => {
          if (active) store.getState().loadWorkflow(savedWorkflow)
        },
      },
    })
    return dismiss
  })
  useEffect(() => sayRestored(), [sayRestored])

  if (!edits) return null
  return (
    <AlertDialog open={undecided}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("conflict.title")}</AlertDialogTitle>
          <AlertDialogDescription>{t("conflict.description", { time })}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel
            onClick={() => {
              setUndecided(false)
              void discardEditorRecovery(store, edits)
            }}
          >
            {t("discard")}
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              setUndecided(false)
              restoreUnsavedEdits(store, edits)
            }}
          >
            {t("conflict.use")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
