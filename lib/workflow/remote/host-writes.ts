/**
 * A paired client's workflow writes, shipped to the Host that owns them.
 *
 * On a paired phone the editor used to save into the local Dexie mirror and
 * stop there: the Host never learned of the edit, its next sync pull put the
 * old row back, and pressing Run executed whatever the Host had. Now every
 * create and save the client makes keeps its optimistic mirror write AND goes
 * to the Host through the durable outbound queue (`workflow_create` /
 * `workflow_update`), so it survives a reload, retries with one idempotency
 * key, and is visible in the queue UI when it fails.
 *
 * Every write for one workflow rides the channel `workflow:<id>`. The queue
 * dispatches only a channel's lowest outstanding sequence, so a create always
 * reaches the Host before the saves that follow it, and a run that waits for
 * {@link awaitWorkflowHostWritesSettled} runs the last save, not an older one.
 *
 * Saves carry the whole definition, so of two saves the Host has not seen only
 * the later one says anything: an unsent earlier save is dropped when a newer
 * one is queued (the same collapse the queue applies to HostState drafts).
 */

import { getDb } from "@/lib/db/schema"
import { enqueueOnChannel } from "@/lib/db/mobile-outbound-queue"
import type { MobileOutboundJobRow, MobileOutboundStatus } from "@/lib/db/mobile-outbound-types"
import {
  buildWorkflowRow,
  getWorkflow,
  projectPersistedWorkflowTriggers,
  type WorkflowDraft,
} from "@/lib/db/workflows"
import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import type { VisualWorkflow, WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

import type {
  WorkflowMutationOptions,
  WorkflowMutationResult,
} from "@/lib/workflow/publish/publication-lifecycle"

import { workflowWriteAuthority } from "./write-authority"

/** The queued commands that carry a workflow definition to the Host. */
export const WORKFLOW_HOST_WRITE_COMMANDS = ["workflow_create", "workflow_update"] as const

const WRITE_COMMANDS: ReadonlySet<string> = new Set(WORKFLOW_HOST_WRITE_COMMANDS)

/** Rows the Host may still apply. `failed` is never written, kept for old rows. */
const IN_FLIGHT: ReadonlySet<MobileOutboundStatus> = new Set(["pending", "sending", "failed"])

/** Rows the Host refused, or the queue gave up on. */
const REFUSED: ReadonlySet<MobileOutboundStatus> = new Set([
  "deadlettered",
  "rejected",
  "conflicted",
])

export function workflowHostChannel(workflowId: string): string {
  return `workflow:${workflowId}`
}

/**
 * The definition fields an editor owns. Identity, timestamps, the publication
 * projection and derivation markers are the Host's, and its writers ignore
 * them anyway.
 */
const DEFINITION_FIELDS = [
  "name",
  "description",
  "icon",
  "tags",
  "nodes",
  "edges",
  "settings",
  "credentials",
  "viewport",
  "isTemplate",
  "folderId",
  "complexity",
  "variables",
  "pinData",
  "staticData",
] as const satisfies ReadonlyArray<keyof VisualWorkflow>

/**
 * The definition as the wire carries it. A field the editor cleared is sent as
 * `null` rather than left out: JSON drops `undefined`, and a missing key in a
 * patch means "keep the Host's value", which would resurrect a cleared
 * description or pin set on the Host.
 */
export function workflowDefinitionPayload(workflow: VisualWorkflow): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const field of DEFINITION_FIELDS) {
    const value = workflow[field]
    out[field] = value === undefined ? null : value
  }
  return out
}

/** Rows queued for the Host this client is routed to now; another target's rows are not its. */
function inActiveScope(row: MobileOutboundJobRow): boolean {
  const scope = getActiveRuntimeTargetContext()
  return !scope || (row.accountId === scope.accountId && row.targetId === scope.targetId)
}

function workflowIdOf(row: MobileOutboundJobRow): string | undefined {
  if (!WRITE_COMMANDS.has(row.command)) return undefined
  const id = (row.payload as { id?: unknown } | undefined)?.id
  return typeof id === "string" && id ? id : undefined
}

/** Queue the Host-side creation of a workflow this client just created. */
export async function queueWorkflowCreateOnHost(
  workflow: VisualWorkflow,
  label?: string
): Promise<MobileOutboundJobRow> {
  return enqueueOnChannel({
    command: "workflow_create",
    payload: { id: workflow.id, draft: workflowDefinitionPayload(workflow) },
    channel: workflowHostChannel(workflow.id),
    ...(label ? { label } : {}),
  })
}

/** A workflow to create, under an id its creator already refers to it by, or a new one. */
export interface AuthoredWorkflow {
  id?: string
  draft: WorkflowDraft
}

/**
 * Create workflows the user authored in this process, wherever they belong:
 * all of them, or none.
 *
 * Every authoring surface that adds a workflow (the create dialog, import, a
 * template, extract-to-subworkflow) goes through here. On a paired client the
 * mirror rows, which the editor opens on at once, and the same rows queued to
 * the Host are one transaction: a workflow the Host never hears of would accept
 * saves that all fail.
 */
export async function createAuthoredWorkflows(
  workflows: readonly AuthoredWorkflow[]
): Promise<WorkflowRow[]> {
  const rows = workflows.map(({ draft, id }) => buildWorkflowRow(draft, id))
  const paired = workflowWriteAuthority() === "host"
  const db = getDb()
  await db.transaction("rw", db.workflows, db.mobileOutboundQueue, async () => {
    await db.workflows.bulkAdd(rows)
    if (!paired) return
    for (const row of rows) await queueWorkflowCreateOnHost(row, row.name)
  })
  if (!paired) await Promise.all(rows.map(projectPersistedWorkflowTriggers))
  return rows
}

/** {@link createAuthoredWorkflows} for one workflow. */
export async function createAuthoredWorkflow(
  draft: WorkflowDraft,
  { id }: Pick<AuthoredWorkflow, "id"> = {}
): Promise<WorkflowRow> {
  const [row] = await createAuthoredWorkflows([{ draft, id }])
  return row
}

/**
 * Copy a workflow (built-in or otherwise) into a new editable one. The copy is
 * its own workflow: unpublished, and, of a workflow compiled from a playbook,
 * detached from it (ADR-0254 §2). Its steps keep their ids.
 */
export const duplicateAuthoredWorkflow = (id: string): Promise<WorkflowRow> =>
  copyAuthoredWorkflow(id, (name) => ({ name: `${name} (copy)`, isTemplate: false }))

/** Copy a workflow into a reusable template: the same copy, marked as one. */
export const saveAuthoredWorkflowAsTemplate = (id: string): Promise<WorkflowRow> =>
  copyAuthoredWorkflow(id, (name) => ({ name: `${name} (template)`, isTemplate: true }))

async function copyAuthoredWorkflow(
  id: string,
  as: (name: string) => Pick<WorkflowDraft, "name" | "isTemplate">
): Promise<WorkflowRow> {
  const source = await getWorkflow(id)
  if (!source) throw new Error(`Workflow ${id} not found`)
  return createAuthoredWorkflow({ ...source, ...as(source.name) })
}

/**
 * Save the editor's definition on a paired client: into the mirror, and queued
 * to the Host that owns the workflow, in one transaction. A mirror that moved
 * on without its Host write would make the editor's retry of the same save a
 * conflict with itself. The Host registers the triggers; this client never does.
 */
export async function saveWorkflowThroughHost(
  workflow: VisualWorkflow,
  options: Pick<WorkflowMutationOptions, "expectedUpdatedAt"> = {}
): Promise<WorkflowMutationResult> {
  // Resolved first: a transaction ends while an import is pending.
  const { replaceWorkflowWithPublication } =
    await import("@/lib/workflow/publish/publication-lifecycle")
  const db = getDb()
  return db.transaction("rw", db.workflows, db.skills, db.mobileOutboundQueue, async () => {
    const saved = await replaceWorkflowWithPublication(workflow, Date.now(), {
      ...options,
      monotonic: true,
    })
    if (!saved) throw new Error(`Workflow ${workflow.id} not found`)
    await queueWorkflowSaveOnHost(saved.workflow, saved.workflow.name)
    return saved
  })
}

/** Queue a save of the whole definition to the Host, dropping any unsent older save. */
export async function queueWorkflowSaveOnHost(
  workflow: VisualWorkflow,
  label?: string
): Promise<MobileOutboundJobRow> {
  const channel = workflowHostChannel(workflow.id)
  const db = getDb()
  // Earlier saves this one makes moot: those still waiting (a retried
  // `pending` row may already be applied, which is still fine — this save
  // carries everything it did) and those the queue gave up on, whose failure
  // this save now answers for. A `sending` row is on the wire and stays.
  const superseded = await db.mobileOutboundQueue
    .where("status")
    .anyOf(["pending", ...REFUSED])
    .filter(
      (row) => row.command === "workflow_update" && row.channel === channel && inActiveScope(row)
    )
    .primaryKeys()
  if (superseded.length > 0) await db.mobileOutboundQueue.bulkDelete(superseded as string[])
  return enqueueOnChannel({
    command: "workflow_update",
    payload: { id: workflow.id, patch: workflowDefinitionPayload(workflow) },
    channel,
    ...(label ? { label } : {}),
  })
}

/**
 * Every workflow id with a create or save the Host has not applied yet. The
 * mirror pull defers those rows (see `lib/workflow/sync/workflows.ts`) so a
 * delta that predates the write cannot undo the edit on screen.
 *
 * Never throws: a Dexie failure degrades to "nothing pending", which costs a
 * flicker, where a throw would stop the table from syncing at all.
 */
export async function pendingWorkflowHostWriteIds(): Promise<Set<string>> {
  const ids = new Set<string>()
  try {
    const rows = await getDb()
      .mobileOutboundQueue.where("status")
      .anyOf([...IN_FLIGHT])
      .toArray()
    for (const row of rows) {
      if (!inActiveScope(row)) continue
      const id = workflowIdOf(row)
      if (id) ids.add(id)
    }
  } catch {
    // See above.
  }
  return ids
}

export type WorkflowHostWriteSettlement =
  | { outcome: "settled" }
  | { outcome: "refused"; command: string; error: string }
  | { outcome: "pending" }

/**
 * Wait until the Host has applied every queued write for `workflowId`.
 *
 * `settled` when nothing is outstanding and the newest write was delivered (or
 * there never was one: a workflow that came from the Host). `refused` when the
 * newest write was given up on — the Host's copy is not what the client shows,
 * so running it would run something else. `pending` when the Host has not
 * answered within `timeoutMs`; the writes stay queued.
 */
export async function awaitWorkflowHostWritesSettled(
  workflowId: string,
  options: { timeoutMs: number; pollMs?: number }
): Promise<WorkflowHostWriteSettlement> {
  const channel = workflowHostChannel(workflowId)
  const deadline = Date.now() + options.timeoutMs
  const pollMs = options.pollMs ?? 250
  for (;;) {
    const rows = await getDb()
      .mobileOutboundQueue.filter(
        (row) => row.channel === channel && WRITE_COMMANDS.has(row.command) && inActiveScope(row)
      )
      .toArray()
    if (!rows.some((row) => IN_FLIGHT.has(row.status))) {
      const newest = rows.sort(
        (left, right) =>
          (right.clientSeq ?? 0) - (left.clientSeq ?? 0) || right.createdAt - left.createdAt
      )[0]
      if (newest && REFUSED.has(newest.status)) {
        return {
          outcome: "refused",
          command: newest.command,
          error: newest.lastError ?? newest.rejectionCode ?? newest.status,
        }
      }
      return { outcome: "settled" }
    }
    if (Date.now() >= deadline) return { outcome: "pending" }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}
