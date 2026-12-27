"use client"

/**
 * The store behind an open workflow editor: the draft, its undo history and
 * its unsaved edits. The route owns it, not the editor it shows, because the
 * route swaps the wide editor for the narrow one when the window crosses the
 * breakpoint and the edits have to be in both.
 */

import { useEffect, useState } from "react"

import { createEditorStore, type EditorStore } from "@/lib/workflow/editor/store"
import {
  continuesStored,
  restoreUnsavedEdits,
  type WorkflowUnsavedEditsRow,
} from "@/lib/workflow/editor/unsaved-edits"
import { subscribePluginCatalog } from "@/lib/workflow/nodes/catalog"
import { consumeRunReproHandoff } from "@/lib/workflow/runs/run-repro"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

export interface WorkflowEditorSeed {
  workflow: VisualWorkflow
  /** Open this copilot template's slot form in the Templates panel on load. */
  initialTemplateId?: string
  /** Consume a staged reproduction session of this historical run. */
  initialReproRunId?: string
  /** What an earlier visit left unsaved (`UnsavedEdits` says so or asks). */
  unsavedEdits?: WorkflowUnsavedEditsRow
}

/** One store per workflow id; opening another workflow starts a new one. */
export function useWorkflowEditorStore(seed: WorkflowEditorSeed): EditorStore {
  const [store, setStore] = useState<EditorStore>(() => seedEditorStore(seed))
  const [storedWorkflowId, setStoredWorkflowId] = useState(seed.workflow.id)
  if (storedWorkflowId !== seed.workflow.id) {
    setStoredWorkflowId(seed.workflow.id)
    // A store is a function, which React would take for an updater.
    setStore(() => seedEditorStore(seed))
  }
  useEffect(() => judgeAgainstLivePlugins(store), [store])
  return store
}

/**
 * A plugin's nodes are judged by what it registered, and it can start, stop or
 * reload while its nodes are on the canvas. One plugin registers its nodes in
 * one go, so they are judged once after it.
 */
function judgeAgainstLivePlugins(store: EditorStore): () => void {
  let pending: ReturnType<typeof setTimeout> | undefined
  const unsubscribe = subscribePluginCatalog(() => {
    pending ??= setTimeout(() => {
      pending = undefined
      store.getState().revalidateAll()
      store.getState().recomputeDiagnostics()
    }, 0)
  })
  return () => {
    unsubscribe()
    clearTimeout(pending)
  }
}

function seedEditorStore({
  workflow,
  initialTemplateId,
  initialReproRunId,
  unsavedEdits,
}: WorkflowEditorSeed): EditorStore {
  const store = createEditorStore(workflow)
  if (unsavedEdits && continuesStored(unsavedEdits, workflow)) {
    restoreUnsavedEdits(store, unsavedEdits)
  }
  if (initialTemplateId) store.getState().requestTemplate(initialTemplateId)
  if (initialReproRunId) {
    const staged = consumeRunReproHandoff(workflow.id, initialReproRunId)
    if (staged) store.getState().applyReproSession(staged)
  }
  return store
}
