/**
 * What the user authors in the workflow library and the editor, written where
 * the workflows belong.
 *
 * A process that owns its workflows writes its tables. A paired client writes
 * its mirror, which the screen shows at once, AND queues the same change to the
 * Host, in one transaction: a mirror-only write is undone by the next sync pull,
 * and the Host would go on running what it had. The durable outbound queue
 * survives a reload, retries with one idempotency key, and shows a failed row.
 *
 * Every write for one workflow rides the channel `workflow:<id>`. The queue
 * dispatches only a channel's lowest outstanding sequence, so a create always
 * reaches the Host before the saves that follow it, and a run that waits for
 * {@link awaitWorkflowHostWritesSettled} runs the last save, not an older one.
 *
 * Saves carry the whole definition, so of two saves the Host has not seen only
 * the later one says anything: an unsent earlier save is dropped when a newer
 * one is queued (the same collapse the queue applies to HostState drafts).
 *
 * Every change names what it was made from (`baseDigests`). The Host may have
 * moved on while this client was away, and it refuses a change of something the
 * client never saw (`draft_changed`, `deletion_scope_changed`). A refused save
 * is not lost: {@link replaceMirroredWorkflows} keeps it as unsaved edits when
 * the Host's version takes its place, and the editor asks which one to use.
 */

import { nanoid } from "nanoid"

import {
  deleteUnsavedEdits,
  type WorkflowUnsavedEditsRow,
} from "@/lib/workflow/editor/unsaved-edits"
import { getDb } from "@/lib/db/schema"
import {
  captureOutboundQueueScope,
  enqueueInScope,
  enqueueOnChannel,
  type OutboundQueueScope,
} from "@/lib/db/mobile-outbound-queue"
import type { MobileOutboundJobRow, MobileOutboundStatus } from "@/lib/db/mobile-outbound-types"
import {
  createFolder,
  deleteFolder,
  renameFolder,
  type FolderDraft,
} from "@/lib/db/workflow-folders"
import {
  buildWorkflowRow,
  deleteWorkflow,
  finishWorkflowDeletion,
  getWorkflow,
  organizeWorkflows,
  projectPersistedWorkflowTriggers,
  updateWorkflow,
  WorkflowCleanupError,
  WorkflowSaveConflictError,
  type WorkflowDraft,
  type WorkflowPatch,
  type WorkflowPlacement,
} from "@/lib/db/workflows"
import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import {
  assertDeletionSeen,
  WorkflowDeletionChangedError,
  type WorkflowDeletionImpact,
  type WorkflowDeletionScope,
} from "@/lib/workflow/publish/deletion-impact"
import type { WorkflowMutationResult } from "@/lib/workflow/publish/publication-lifecycle"
import type { WorkflowFolder } from "@/types/workflow/folder"
import type { VisualWorkflow, WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

import {
  isWholeDefinition,
  workflowDefinitionDigest,
  workflowDefinitionPayload,
  workflowFieldsDigest,
} from "./definition"
import { workflowChangedRefusal } from "./run-rejection"
import { workflowWriteAuthority } from "./write-authority"

/** The queued commands that change a workflow or a folder on the Host. */
const WRITE_COMMANDS: ReadonlySet<string> = new Set([
  "workflow_create",
  "workflow_update",
  "workflow_delete",
  "workflow_folder_upsert",
  "workflow_folder_delete",
])

/** Folder writes share one channel: a folder is made before what it contains. */
const FOLDER_CHANNEL = "workflow-folders"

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

/** Rows queued for the Host this client is routed to now; another target's rows are not its. */
function inActiveScope(row: MobileOutboundJobRow): boolean {
  const scope = getActiveRuntimeTargetContext()
  return !scope || (row.accountId === scope.accountId && row.targetId === scope.targetId)
}

function writtenIdOf(row: MobileOutboundJobRow): string | undefined {
  if (!WRITE_COMMANDS.has(row.command)) return undefined
  const id = (row.payload as { id?: unknown } | undefined)?.id
  return typeof id === "string" && id ? id : undefined
}

/** The updates of a workflow the Host is not known to have applied, in the order queued. */
async function unappliedUpdates(workflowId: string): Promise<MobileOutboundJobRow[]> {
  const channel = workflowHostChannel(workflowId)
  const rows = await getDb()
    .mobileOutboundQueue.where("status")
    .anyOf([...IN_FLIGHT, ...REFUSED])
    .filter(
      (row) => row.command === "workflow_update" && row.channel === channel && inActiveScope(row)
    )
    .toArray()
  return rows.sort((left, right) => (left.clientSeq ?? 0) - (right.clientSeq ?? 0))
}

/**
 * Every definition the Host may hold that this client has seen: the mirror's
 * before the change (`stored`), and whatever the updates on their way were made
 * from or would leave behind. An update whose answer was lost may have been
 * applied or not, so neither side of it is a surprise.
 */
function seenDefinitions(
  stored: VisualWorkflow,
  unapplied: readonly MobileOutboundJobRow[]
): string[] {
  const digests = new Set([workflowDefinitionDigest(stored)])
  for (const { payload } of unapplied) {
    const { baseDigests, patch } = payload as { baseDigests?: string[]; patch: VisualWorkflow }
    for (const digest of baseDigests ?? []) digests.add(digest)
    if (isWholeDefinition(patch)) digests.add(workflowDefinitionDigest(patch))
  }
  return [...digests]
}

/**
 * Drop the queued updates a later write makes moot: those still waiting (a
 * retried `pending` row may already be applied, which is still fine) and those
 * the queue gave up on, whose failure the later write now answers for. A
 * `sending` row is on the wire and stays.
 */
async function dropSuperseded(unapplied: readonly MobileOutboundJobRow[]): Promise<void> {
  const superseded = unapplied.filter(({ status }) => status !== "sending").map(({ id }) => id)
  if (superseded.length > 0) await getDb().mobileOutboundQueue.bulkDelete(superseded)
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
 *
 * `base` is the row the editor started from. The mirror's timestamp cannot say
 * whether somebody else saved since: the Host confirms the client's own save
 * under its own clock, and the next pull writes that row. Its content can.
 */
export async function saveWorkflowThroughHost(
  workflow: VisualWorkflow,
  { base, recovery }: { base?: VisualWorkflow; recovery?: WorkflowUnsavedEditsRow } = {}
): Promise<WorkflowMutationResult> {
  const scope = captureOutboundQueueScope()
  // Resolved first: a transaction ends while an import is pending.
  const { replaceWorkflowWithPublication } =
    await import("@/lib/workflow/publish/publication-lifecycle")
  const { db } = scope
  scope.assertActive()
  return db.transaction(
    "rw",
    db.workflows,
    db.skills,
    db.workflowUnsavedEdits,
    db.mobileOutboundQueue,
    async () => {
      const mirrored = await db.workflows.get(workflow.id)
      if (
        base &&
        mirrored &&
        workflowDefinitionDigest(mirrored) !== workflowDefinitionDigest(base)
      ) {
        throw new WorkflowSaveConflictError(
          workflow.id,
          base.updatedAt,
          mirrored.updatedAt,
          mirrored
        )
      }
      scope.assertActive()
      const saved = await replaceWorkflowWithPublication(workflow, Date.now(), { monotonic: true })
      if (!saved) throw new Error(`Workflow ${workflow.id} not found`)
      if (recovery) await deleteUnsavedEdits(workflow.id, recovery, db)
      await queueWorkflowSaveOnHost(saved.workflow, mirrored ?? saved.workflow, scope)
      return saved
    }
  )
}

/** Change some of a workflow's authored fields. Undefined when there is no such workflow. */
export async function updateAuthoredWorkflow(
  id: string,
  patch: WorkflowPatch
): Promise<VisualWorkflow | undefined> {
  if (workflowWriteAuthority() === "local") return updateWorkflow(id, patch)
  const { updateWorkflowWithPublication } =
    await import("@/lib/workflow/publish/publication-lifecycle")
  const db = getDb()
  return db.transaction("rw", db.workflows, db.skills, db.mobileOutboundQueue, async () => {
    const before = await db.workflows.get(id)
    const saved = await updateWorkflowWithPublication(id, patch, Date.now(), { monotonic: true })
    if (before && saved) await queueWorkflowPatchOnHost(before, saved.workflow.name, patch)
    return saved?.workflow
  })
}

/** File or tag workflows; a function decides per row, and undefined leaves it alone. */
export async function organizeAuthoredWorkflows(
  ids: readonly string[],
  change: WorkflowPlacement | ((row: WorkflowRow) => WorkflowPlacement | undefined)
): Promise<void> {
  if (workflowWriteAuthority() === "local") {
    await organizeWorkflows(ids, change)
    return
  }
  const db = getDb()
  await db.transaction("rw", db.workflows, db.mobileOutboundQueue, async () => {
    const before = new Map<string, WorkflowRow>()
    const changed = await organizeWorkflows(ids, (row) => {
      before.set(row.id, row)
      return typeof change === "function" ? change(row) : change
    })
    for (const { row, placement } of changed) {
      // Each device has its own copy of a built-in; the two are not synced.
      if (!row.isBuiltIn) {
        await queueWorkflowPatchOnHost(before.get(row.id)!, row.name, placement)
      }
    }
  })
}

/** What became of one workflow of a delete. `error` is what the user can be told. */
export type WorkflowDeletionOutcome = { id: string; name: string } & (
  | { status: "deleted" }
  | { status: "kept"; error: string }
  /** Kept: it is not, or no longer only, what the user was shown. */
  | { status: "changed" }
  /** Gone and offline, but something it left behind could not be cleared away. */
  | { status: "uncleared"; error: string; workflow: WorkflowRow }
)

export interface DeleteAuthoredWorkflowsOptions {
  /** What the user was shown of each (`describeWorkflowDeletion`). */
  seen: WorkflowDeletionImpact["seen"]
  /** What the queue calls the delete of a workflow. */
  label?: (name: string) => string
}

/** A workflow the user was shown nothing of is never deleted. */
const SHOWN_NOTHING: WorkflowDeletionScope = { definitions: [], environments: [] }

/**
 * Delete workflows, one outcome for each. One that would take away more than
 * the user was shown is kept. Here each is a delete of its own, and one that
 * fails keeps none of the others. On a paired client they leave the mirror and
 * join the queue to the Host together, or this rejects and none did; the Host
 * compares again what the client saw of its definition and its publications.
 */
export async function deleteAuthoredWorkflows(
  workflows: readonly Pick<WorkflowRow, "id" | "name">[],
  { seen, label = (name) => name }: DeleteAuthoredWorkflowsOptions
): Promise<WorkflowDeletionOutcome[]> {
  if (workflowWriteAuthority() === "local") {
    return Promise.all(
      workflows.map((row) =>
        settleDeletion(row, () => deleteWorkflow(row.id, { seen: seen[row.id] ?? SHOWN_NOTHING }))
      )
    )
  }
  const { deleteWorkflowWithPublication } =
    await import("@/lib/workflow/publish/publication-lifecycle")
  const db = getDb()
  return db.transaction(
    "rw",
    [
      db.workflows,
      db.skills,
      db.workflowDeployments,
      db.workflowApps,
      db.workflowRuns,
      db.syncTombstones,
      db.mobileOutboundQueue,
    ],
    async () => {
      const outcomes: WorkflowDeletionOutcome[] = []
      for (const { id, name } of workflows) {
        const shown = seen[id] ?? SHOWN_NOTHING
        // Compared here, not in the delete: an error there would undo the others.
        const outcome = await settleDeletion({ id, name }, () => assertDeletionSeen(id, shown))
        outcomes.push(outcome)
        if (outcome.status !== "deleted") continue
        const stored = await db.workflows.get(id)
        const unapplied = await unappliedUpdates(id)
        await deleteWorkflowWithPublication(id)
        await dropSuperseded(unapplied)
        await enqueueOnChannel({
          command: "workflow_delete",
          payload: {
            id,
            baseDigests: stored ? seenDefinitions(stored, unapplied) : [],
            environments: shown.environments,
          },
          channel: workflowHostChannel(id),
          label: label(name),
        })
      }
      return outcomes
    }
  )
}

/** Try again only what a delete left undone, held to what the user sees now. */
export async function retryWorkflowDeletions(
  outcomes: readonly WorkflowDeletionOutcome[],
  options: DeleteAuthoredWorkflowsOptions
): Promise<WorkflowDeletionOutcome[]> {
  const again = outcomes.filter(({ status }) => status === "kept" || status === "changed")
  const settled = new Map(
    [
      ...(again.length > 0 ? await deleteAuthoredWorkflows(again, options) : []),
      ...(await Promise.all(
        outcomes.flatMap((outcome) =>
          outcome.status === "uncleared"
            ? [settleDeletion(outcome, () => finishWorkflowDeletion(outcome.workflow))]
            : []
        )
      )),
    ].map((outcome) => [outcome.id, outcome])
  )
  return outcomes.map((outcome) => settled.get(outcome.id) ?? outcome)
}

async function settleDeletion(
  { id, name }: Pick<WorkflowRow, "id" | "name">,
  run: () => Promise<void>
): Promise<WorkflowDeletionOutcome> {
  try {
    await run()
    return { id, name, status: "deleted" }
  } catch (error) {
    if (error instanceof WorkflowDeletionChangedError) return { id, name, status: "changed" }
    const message = error instanceof Error ? error.message : String(error)
    return error instanceof WorkflowCleanupError
      ? { id, name, status: "uncleared", error: message, workflow: error.workflow }
      : { id, name, status: "kept", error: message }
  }
}

/** Create a library folder. */
export async function createAuthoredFolder(draft: FolderDraft): Promise<WorkflowFolder> {
  return changeFolder(async () => {
    const folder = await createFolder(draft)
    return { result: folder, queued: folder }
  })
}

/** Rename a library folder. */
export async function renameAuthoredFolder(id: string, name: string): Promise<void> {
  await changeFolder(async () => {
    const folder = await renameFolder(id, name)
    return { result: undefined, queued: folder }
  })
}

/** Delete a library folder; what it holds moves up to its parent, on the Host too. */
export async function deleteAuthoredFolder(id: string): Promise<void> {
  await changeFolder(async () => {
    const folder = await deleteFolder(id)
    return { result: undefined, queued: folder, deleted: true }
  })
}

/** Write a folder change, and queue the folder as it now is (or its deletion) to the Host. */
async function changeFolder<T>(
  write: () => Promise<{ result: T; queued?: WorkflowFolder; deleted?: boolean }>
): Promise<T> {
  if (workflowWriteAuthority() === "local") return (await write()).result
  const db = getDb()
  return db.transaction(
    "rw",
    db.workflows,
    db.workflowFolders,
    db.syncTombstones,
    db.mobileOutboundQueue,
    async () => {
      const { result, queued, deleted } = await write()
      if (queued) {
        const { id, name, parentFolderId, color, icon } = queued
        await enqueueOnChannel({
          ...(deleted
            ? { command: "workflow_folder_delete", payload: { id } }
            : {
                command: "workflow_folder_upsert",
                payload: {
                  id,
                  name,
                  parentFolderId,
                  ...(color ? { color } : {}),
                  ...(icon ? { icon } : {}),
                },
              }),
          channel: FOLDER_CHANNEL,
          label: name,
        })
      }
      return result
    }
  )
}

/**
 * Queue a change to some fields of `before`. It joins the saves queued before it
 * instead of replacing them, because it does not carry what they do. The Host
 * compares those fields only: somebody else's change of another one may stand.
 */
async function queueWorkflowPatchOnHost(
  before: VisualWorkflow,
  label: string,
  patch: WorkflowPatch
): Promise<void> {
  const unapplied = await unappliedUpdates(before.id)
  await enqueueOnChannel({
    command: "workflow_update",
    payload: {
      id: before.id,
      patch: Object.fromEntries(
        Object.entries(patch).map(([field, value]) => [field, value === undefined ? null : value])
      ),
      baseDigests: [
        workflowFieldsDigest(before, Object.keys(patch)),
        ...seenDefinitions(before, unapplied),
      ],
    },
    channel: workflowHostChannel(before.id),
    label,
  })
}

/**
 * Queue a save of the whole definition to the Host, dropping any unsent older
 * update. `before` is the mirror's row before the save.
 */
export async function queueWorkflowSaveOnHost(
  workflow: VisualWorkflow,
  before: VisualWorkflow,
  scope: OutboundQueueScope = captureOutboundQueueScope()
): Promise<MobileOutboundJobRow> {
  const { db } = scope
  return db.transaction("rw", db.mobileOutboundQueue, async () => {
    scope.assertActive()
    const unapplied = await unappliedUpdates(workflow.id)
    await dropSuperseded(unapplied)
    return enqueueInScope(scope, {
      command: "workflow_update",
      payload: {
        id: workflow.id,
        patch: workflowDefinitionPayload(workflow),
        baseDigests: seenDefinitions(before, unapplied),
      },
      channel: workflowHostChannel(workflow.id),
      label: workflow.name,
    })
  })
}

/**
 * Write the Host's rows over the mirror's. A save the Host refused, or never
 * took, is still what the mirror shows: that version moves to the workflow's
 * unsaved edits, so the editor asks which of the two to use, and the queued save
 * it stood for is done with. Edits newer than the save already contain it.
 */
export async function replaceMirroredWorkflows(rows: readonly WorkflowRow[]): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    db.workflows,
    db.workflowUnsavedEdits,
    db.mobileOutboundQueue,
    async () => {
      for (const row of rows) {
        const refused = (await unappliedUpdates(row.id)).filter(
          ({ status, payload }) => REFUSED.has(status) && isWholeDefinition(payload.patch as object)
        )
        const save = refused.at(-1)
        if (!save) continue
        const mirrored = await db.workflows.get(row.id)
        const edits = await db.workflowUnsavedEdits.get(row.id)
        if (
          mirrored &&
          workflowDefinitionDigest(mirrored) !== workflowDefinitionDigest(row) &&
          (!edits || edits.updatedAt < save.createdAt)
        ) {
          await db.workflowUnsavedEdits.put({
            workflowId: row.id,
            copyId: nanoid(),
            workflow: mirrored,
            baseDigest: workflowDefinitionDigest(mirrored),
            updatedAt: save.createdAt,
          })
        }
        await db.mobileOutboundQueue.bulkDelete(refused.map(({ id }) => id))
      }
      await db.workflows.bulkPut([...rows])
    }
  )
}

/**
 * Every workflow and folder id with a write the Host has not applied yet. The
 * mirror pull defers those rows (see `lib/workflow/sync/`) so a delta that
 * predates the write cannot undo the edit on screen.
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
      const id = writtenIdOf(row)
      if (id) ids.add(id)
    }
  } catch {
    // See above.
  }
  return ids
}

export type WorkflowHostWriteSettlement =
  | { outcome: "settled" }
  | {
      outcome: "refused"
      command: string
      /** `draft_changed` when the Host's workflow is not the one the write was made from. */
      reason: "draft_changed" | "host_write_refused"
      error: string
    }
  | { outcome: "pending" }

/**
 * Wait until the Host has applied every queued write for `workflowId`.
 *
 * `settled` when nothing is outstanding and the newest write was delivered (or
 * there never was one: a workflow that came from the Host). `refused` when the
 * newest write was given up on and the client still shows it, so the Host would
 * run something else. Once the Host's row has replaced it in the mirror, the two
 * agree again and the refusal is only a matter for the queue. `pending` when the Host has not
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
      if (newest && REFUSED.has(newest.status) && (await stillShown(workflowId, newest))) {
        const error = newest.lastError ?? newest.rejectionCode ?? newest.status
        return {
          outcome: "refused",
          command: newest.command,
          reason:
            workflowChangedRefusal(newest.command, error) === "draft_changed"
              ? "draft_changed"
              : "host_write_refused",
          error,
        }
      }
      return { outcome: "settled" }
    }
    if (Date.now() >= deadline) return { outcome: "pending" }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

/** Whether the mirror still shows what a refused write left there. */
async function stillShown(
  workflowId: string,
  { command, payload }: MobileOutboundJobRow
): Promise<boolean> {
  if (command === "workflow_create") return true
  const mirrored = await getDb().workflows.get(workflowId)
  if (command === "workflow_delete") return !mirrored
  const patch = payload.patch as object
  const fields = Object.keys(patch)
  return !mirrored || workflowFieldsDigest(mirrored, fields) === workflowFieldsDigest(patch, fields)
}
