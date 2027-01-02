/**
 * What a paired client does with the Host's answer to a queued change of a
 * workflow (`./host-writes.ts`), once the screen that made it may be gone.
 *
 * The mirror already shows the change. When the Host refuses it because the
 * workflow is not the one it was made from, nothing changed upstream that a
 * delta pull must bring, so the mirrored tables are read again from the Host.
 * That also moves a refused save to the workflow's unsaved edits
 * (`replaceMirroredWorkflows`). Listeners (the toasts of the outbound runner
 * provider) are told once the Host's version is back.
 */

import { getDb } from "@/lib/db/schema"
import type { MobileOutboundJobRow } from "@/lib/db/mobile-outbound-types"
import { unclearedDeletion } from "@/lib/queue/outbound-queue"
import type { SyncableTable } from "@/lib/sync/types"

import { workflowChangedRefusal, workflowRunRefusalOf } from "./run-rejection"

export interface WorkflowHostWriteNotice {
  workflowId: string
  name: string
  outcome:
    | "save-refused"
    | "delete-refused"
    /** Deleted on the Host, which still has something of it to clear away. */
    | "delete-uncleared"
}

type Listener = (notice: WorkflowHostWriteNotice) => void

const listeners = new Set<Listener>()

export function subscribeWorkflowHostWriteNotices(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Long enough for the queue to record the refusal, and for a burst to share one pull. */
export const WORKFLOW_WRITE_FOLLOW_UP_MS = 1_500

const WORKFLOW_ROW_COMMANDS: ReadonlySet<string> = new Set([
  "workflow_create",
  "workflow_update",
  "workflow_delete",
])

/** What a change of a workflow touches in the mirror; a delete also takes its publications. */
const MIRRORED: readonly SyncableTable[] = ["workflows", "workflowDeployments", "skills"]

/** Put the Host's workflows back in the mirror, whatever was changed here. */
export async function restoreWorkflowsFromHost(): Promise<void> {
  const { rewindSyncTable, runSyncDown } = await import("@/lib/sync/companion-sync")
  for (const table of MIRRORED) rewindSyncTable(table)
  await runSyncDown({ only: MIRRORED })
}

/**
 * Give up on a queued row. When it changed a workflow, the mirror still shows
 * the change and the Host never will, so the Host's workflows come back.
 */
export async function discardWorkflowHostWrite(
  { command }: Pick<MobileOutboundJobRow, "command">,
  discard: () => Promise<void>,
  restore: () => Promise<void> = restoreWorkflowsFromHost
): Promise<void> {
  await discard()
  if (WORKFLOW_ROW_COMMANDS.has(command)) await restore()
}

let waiting = new Map<string, Omit<WorkflowHostWriteNotice, "name">>()
let timer: ReturnType<typeof setTimeout> | undefined

export type WorkflowHostAnswer = { ok: true; result: unknown } | { ok: false; error: unknown }

export function settleWorkflowHostWrite(
  command: string,
  payload: Record<string, unknown>,
  answer: WorkflowHostAnswer,
  restore: () => Promise<void> = restoreWorkflowsFromHost
): void {
  const workflowId = payload.id
  if (typeof workflowId !== "string") return
  const outcome = outcomeOf(command, answer)
  if (!outcome) return
  if (outcome === "delete-uncleared") {
    void announce([{ workflowId, outcome }])
    return
  }
  waiting.set(workflowId, { workflowId, outcome })
  clearTimeout(timer)
  timer = setTimeout(() => {
    const refused = [...waiting.values()]
    waiting = new Map()
    // Offline again: the next pull starts from the beginning all the same.
    void restore()
      .catch(() => undefined)
      .then(() => announce(refused))
  }, WORKFLOW_WRITE_FOLLOW_UP_MS)
}

function outcomeOf(
  command: string,
  answer: WorkflowHostAnswer
): WorkflowHostWriteNotice["outcome"] | undefined {
  if (answer.ok) {
    return command === "workflow_delete" && unclearedDeletion(answer.result) !== undefined
      ? "delete-uncleared"
      : undefined
  }
  const refusal = workflowRunRefusalOf(answer.error)
  if (!refusal || !workflowChangedRefusal(command, `${refusal.reason}: ${refusal.detail}`)) {
    return undefined
  }
  return command === "workflow_delete" ? "delete-refused" : "save-refused"
}

async function announce(notices: readonly Omit<WorkflowHostWriteNotice, "name">[]): Promise<void> {
  const { workflows, mobileOutboundQueue } = getDb()
  for (const notice of notices) {
    const name =
      (await workflows.get(notice.workflowId))?.name ??
      // A deleted one is named by the row that deletes it.
      (await mobileOutboundQueue.filter((row) => row.payload.id === notice.workflowId).last())
        ?.label ??
      notice.workflowId
    for (const listener of listeners) listener({ ...notice, name })
  }
}
