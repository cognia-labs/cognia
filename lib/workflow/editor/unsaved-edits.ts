/**
 * A copy of the edits an open editor has not saved. There are many ways out of
 * the editor (its back link, a gesture, a reload, a crash) and most cannot be
 * held up to ask, so the edits are kept instead and are back when the workflow
 * is opened again.
 */

import { loggers } from "@cognia/logging"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

import { getDb } from "@/lib/db/schema"
import { workflowDefinitionDigest } from "@/lib/workflow/remote/definition"
import type { EditorStore } from "./store"

export interface WorkflowUnsavedEditsRow {
  workflowId: string
  /** The whole draft as the editor held it. */
  workflow: VisualWorkflow
  /**
   * `workflowDefinitionDigest` of the stored workflow the edits were made on.
   * Not its `updatedAt`: publishing moves that without changing the workflow,
   * and on a paired client the Host stamps its own.
   */
  baseDigest: string
  updatedAt: number
}

/** The longest an edit waits before it is written. */
export const UNSAVED_EDITS_WRITE_MS = 800

export function readUnsavedEdits(workflowId: string): Promise<WorkflowUnsavedEditsRow | undefined> {
  return getDb().workflowUnsavedEdits.get(workflowId)
}

export async function deleteUnsavedEdits(workflowId: string): Promise<void> {
  await getDb().workflowUnsavedEdits.delete(workflowId)
}

/** Whether the edits continue the stored workflow, or it was saved since. */
export function continuesStored(
  edits: Pick<WorkflowUnsavedEditsRow, "baseDigest">,
  stored: VisualWorkflow
): boolean {
  return edits.baseDigest === workflowDefinitionDigest(stored)
}

/**
 * Put kept edits into an editor that shows the stored workflow, as one edit
 * that can be undone. What the editor does not own stays as it is stored now.
 */
export function restoreUnsavedEdits(
  store: EditorStore,
  { workflow }: WorkflowUnsavedEditsRow
): void {
  const { savedWorkflow, applyWorkflowTransaction } = store.getState()
  const { schemaVersion, interface: contract, published, updatedAt, folderId } = savedWorkflow
  applyWorkflowTransaction({
    ...workflow,
    schemaVersion,
    interface: contract,
    published,
    updatedAt,
    folderId,
  })
}

/**
 * Keep the copy in step with an editor until the returned function is called:
 * written while there are unsaved edits, dropped once they are saved or given
 * up. The writes run one after another, so a save is never followed by an older
 * copy.
 */
export function keepUnsavedEdits(store: EditorStore): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let written: Promise<void> = Promise.resolve()

  const write = () => {
    clearTimeout(timer)
    timer = undefined
    const { dirty, savedWorkflow, toWorkflow } = store.getState()
    const edits: WorkflowUnsavedEditsRow | null = dirty
      ? {
          workflowId: savedWorkflow.id,
          workflow: toWorkflow(),
          baseDigest: workflowDefinitionDigest(savedWorkflow),
          updatedAt: Date.now(),
        }
      : null
    written = written
      .then(async () => {
        if (edits) await getDb().workflowUnsavedEdits.put(edits)
        else await deleteUnsavedEdits(savedWorkflow.id)
      })
      .catch((error) => {
        loggers.store.warn("workflow editor: unsaved edits could not be kept", {
          error: String(error),
        })
      })
  }

  const unsubscribe = store.subscribe((state, previous) => {
    if (state.dirty) {
      if (!previous.dirty || state.editRevision !== previous.editRevision) {
        timer ??= setTimeout(write, UNSAVED_EDITS_WRITE_MS)
      }
    } else if (previous.dirty) {
      write()
    }
  })
  // A reload or a closed window ends the page before the timer would fire.
  const writeWhenHidden = () => {
    if (document.visibilityState === "hidden" && timer) write()
  }
  document.addEventListener("visibilitychange", writeWhenHidden)
  return () => {
    unsubscribe()
    document.removeEventListener("visibilitychange", writeWhenHidden)
    if (timer) write()
  }
}
