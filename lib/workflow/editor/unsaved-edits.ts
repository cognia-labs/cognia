/**
 * A copy of the edits an open editor has not saved. There are many ways out of
 * the editor (its back link, a gesture, a reload, a crash) and most cannot be
 * held up to ask, so the edits are kept instead and are back when the workflow
 * is opened again.
 */

import { nanoid } from "nanoid"
import { loggers } from "@cognia/logging"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { getRuntimeTargetContextRevision } from "@/lib/runtime/runtime-target-context"
import { workflowDefinitionDigest } from "@/lib/workflow/remote/definition"
import type { EditorStore } from "./store"

export interface WorkflowUnsavedEditsRow {
  workflowId: string
  copyId?: string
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

function sameCopy(current: WorkflowUnsavedEditsRow, expected: WorkflowUnsavedEditsRow): boolean {
  if (current.workflowId !== expected.workflowId) return false
  if (current.copyId || expected.copyId) return current.copyId === expected.copyId
  return (
    current.updatedAt === expected.updatedAt &&
    current.baseDigest === expected.baseDigest &&
    workflowDefinitionDigest(current.workflow) === workflowDefinitionDigest(expected.workflow)
  )
}

export async function deleteUnsavedEdits(
  workflowId: string,
  expected: WorkflowUnsavedEditsRow,
  db = getDb()
): Promise<void> {
  await db.transaction("rw", db.workflowUnsavedEdits, async () => {
    const current = await db.workflowUnsavedEdits.get(workflowId)
    if (current && sameCopy(current, expected)) await db.workflowUnsavedEdits.delete(workflowId)
  })
}

interface EditorRecovery {
  scope: DatabaseScopeSnapshot
  targetRevision: number
  copy?: WorkflowUnsavedEditsRow
  pending: Promise<void>
}
const recovery = new WeakMap<EditorStore, EditorRecovery>()

function forEditor(store: EditorStore): EditorRecovery {
  let writer = recovery.get(store)
  if (!writer) {
    writer = {
      pending: Promise.resolve(),
      scope: captureDatabaseScope(),
      targetRevision: getRuntimeTargetContextRevision(),
    }
    recovery.set(store, writer)
  }
  return writer
}

export async function discardEditorRecovery(
  store: EditorStore,
  edits: WorkflowUnsavedEditsRow
): Promise<void> {
  const writer = forEditor(store)
  if (writer.scope.isActive()) await deleteUnsavedEdits(edits.workflowId, edits)
}

export function saveWithRecovery<T>(
  store: EditorStore,
  persist: (copy?: WorkflowUnsavedEditsRow) => Promise<T>
): Promise<T> {
  const writer = recovery.get(store)
  if (!writer) return persist()
  const saved = writer.pending.then(async () => {
    writer.scope.assertActive()
    if (writer.targetRevision !== getRuntimeTargetContextRevision())
      throw new Error("outbound_queue_scope_changed")
    const result = await persist(writer.copy)
    writer.copy = undefined
    return result
  })
  writer.pending = saved.then(
    () => undefined,
    () => undefined
  )
  return saved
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
export function restoreUnsavedEdits(store: EditorStore, edits: WorkflowUnsavedEditsRow): void {
  forEditor(store).copy = edits
  const { workflow } = edits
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
  const writer = forEditor(store)
  let editedAt = writer.copy?.updatedAt ?? Date.now()

  const write = () => {
    clearTimeout(timer)
    timer = undefined
    writer.pending = writer.pending
      .then(async () => {
        if (!writer.scope.isActive()) return
        const state = store.getState()
        if (!state.dirty) {
          if (writer.copy) await deleteUnsavedEdits(writer.copy.workflowId, writer.copy)
          writer.copy = undefined
          return
        }
        const edits = {
          workflowId: state.savedWorkflow.id,
          copyId: nanoid(),
          workflow: state.toWorkflow(),
          baseDigest: workflowDefinitionDigest(state.savedWorkflow),
          updatedAt: editedAt,
        }
        const db = getDb()
        const saved = await db.transaction("rw", db.workflowUnsavedEdits, async () => {
          const current = await db.workflowUnsavedEdits.get(edits.workflowId)
          if (
            current &&
            current.updatedAt >= edits.updatedAt &&
            (!writer.copy || !sameCopy(current, writer.copy))
          )
            return false
          await db.workflowUnsavedEdits.put(edits)
          return true
        })
        if (saved) writer.copy = edits
      })
      .catch((error) => {
        loggers.store.warn("workflow editor: unsaved edits could not be kept", {
          error: String(error),
        })
      })
  }

  const unsubscribe = store.subscribe((state, previous) => {
    if (state.editRevision !== previous.editRevision) editedAt = Date.now()
    if (state.dirty) {
      if (state.savedWorkflow !== previous.savedWorkflow) {
        write()
      } else if (!previous.dirty || state.editRevision !== previous.editRevision) {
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
