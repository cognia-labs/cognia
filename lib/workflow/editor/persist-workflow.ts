/**
 * Persist the current editor store through the canonical Dexie write path,
 * then mark the store saved and re-validate. Project local triggers once,
 * outside the editor's recovery queue so later edits can reach disk.
 *
 * Returns validation and publication outcomes so callers can surface their
 * own toast. Saves are never blocked on validation — a dirty draft is allowed
 * on disk.
 *
 * The write carries the snapshot taken here, not whatever the editor holds
 * when it lands. The store's `editRevision` is captured with that snapshot, so
 * an edit made while the write is in flight keeps the editor dirty
 * (`editedDuringSave`) instead of being reported as saved.
 *
 * The issue count is computed synchronously from the exact snapshot being
 * written, never read from `validationByStepId`. That map is the Inspector's
 * debounced per-field cache: an edit made inside its window (or whose queued
 * revalidation was lost) left it describing params the node no longer had,
 * and a save toast built from it reported "1 unresolved issue" for a workflow
 * whose required field had just been filled in.
 */

import type { WorkflowTriggerProjectionResult } from "@/lib/workflow/runtime/reconcile-trigger-registrations"
import {
  commitWorkflowDefinition,
  getWorkflow,
  projectPersistedWorkflowTriggers,
} from "@/lib/db/workflows"
import { saveWithRecovery } from "./unsaved-edits"
import type { EditorStore } from "@/lib/workflow/editor/store"
import { saveWorkflowThroughHost } from "@/lib/workflow/remote/host-writes"
import { workflowWriteAuthority } from "@/lib/workflow/remote/write-authority"
import { validateAllNodes } from "@/lib/workflow/nodes/validate-params"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

export interface PersistEditorWorkflowResult {
  /** The row that was written. */
  workflow: VisualWorkflow
  /** Nodes with at least one param error in the workflow that was written. */
  issueCount: number
  triggerRegistration?: WorkflowTriggerProjectionResult
  publicationInvalidated: boolean
  /**
   * An edit landed while the write was in flight: the editor holds content the
   * saved row does not have, and it is still dirty. Callers that need the
   * saved row to equal the editor (publish) must not proceed.
   */
  editedDuringSave: boolean
  /**
   * The save was also queued to the paired Host that owns this workflow
   * (`lib/workflow/remote/host-writes.ts`). The Host applies it when the
   * queue delivers it; a run of the saved copy waits for that.
   */
  hostWrite: boolean
}

export interface PersistEditorWorkflowOptions {
  /** Skip optimistic concurrency check and overwrite the persisted row. */
  force?: boolean
}

export async function persistEditorWorkflow(
  store: EditorStore,
  options: PersistEditorWorkflowOptions = {}
): Promise<PersistEditorWorkflowResult> {
  // Fold any keystroke still inside the Inspector's revalidation window into
  // the live cache before snapshotting, so badges and the toast converge.
  store.getState().flushPendingRevalidation()
  const state = store.getState()
  const revision = state.editRevision
  const expectedUpdatedAt = options.force
    ? undefined
    : (state.savedAt ??
      (state.baseWorkflow.updatedAt > 0 ? state.baseWorkflow.updatedAt : undefined))
  const wf = state.toWorkflow()
  const savedIssues = validateAllNodes(
    wf.nodes.map((node) => ({
      id: node.id,
      data: {
        kind: node.type,
        typeVersion: node.typeVersion,
        params: (node.data?.params as Record<string, unknown> | undefined) ?? {},
      },
    }))
  )
  // On a paired client the row on this device is a mirror; the Host owns the
  // workflow and gets the same definition through the durable queue.
  const hostWrite = workflowWriteAuthority() === "host"
  const persisted = await saveWithRecovery(store, async (recovery) => {
    const saved = hostWrite
      ? await saveWorkflowThroughHost(wf, {
          base: options.force ? undefined : state.savedWorkflow,
          recovery,
        })
      : await commitWorkflowDefinition(wf, { expectedUpdatedAt, recovery })
    store.getState().markSaved(saved.workflow, { revision })
    return saved
  })
  const triggerRegistration = hostWrite
    ? undefined
    : await projectPersistedWorkflowTriggers(persisted.workflow)
  // Re-sync the live caches with CURRENT data — the user may have kept typing
  // while the write was in flight, so this can differ from `savedIssues`.
  store.getState().revalidateAll()
  store.getState().recomputeDiagnostics()
  return {
    workflow: persisted.workflow,
    issueCount: Object.keys(savedIssues).length,
    ...(triggerRegistration ? { triggerRegistration } : {}),
    publicationInvalidated: persisted.publicationInvalidated,
    editedDuringSave:
      store.getState().dirty || store.getState().savedWorkflow !== persisted.workflow,
    hostWrite,
  }
}

/**
 * Show the workflow as it is stored at this moment, whatever the editor was
 * told about it before. Everything the editor held until then, edits made while
 * the row was being read included, is one Undo away. False when the workflow is
 * not stored (never saved, or deleted since): the editor is left as it is.
 */
export async function reloadStoredWorkflow(store: EditorStore): Promise<boolean> {
  const stored = await getWorkflow(store.getState().savedWorkflow.id)
  if (!stored) return false
  store.getState().loadWorkflow(stored)
  return true
}
