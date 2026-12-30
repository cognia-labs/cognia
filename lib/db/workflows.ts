/**
 * Visual workflow CRUD — mirrors `lib/db/characters.ts` shape so callers find
 * the same `list / get / create / update / delete / duplicate / seed` API.
 *
 * The runtime tables (`workflowRuns`, `workflowRunEvents`) have their own
 * modules to keep this file focused on definitions.
 */

import Dexie from "dexie"
import {
  deleteUnsavedEdits,
  type WorkflowUnsavedEditsRow,
} from "@/lib/workflow/editor/unsaved-edits"
import { recordTriggerRegistration } from "@/lib/workflow/runtime/trigger-registration-health"
import type { WorkflowTriggerProjectionResult } from "@/lib/workflow/runtime/reconcile-trigger-registrations"
import type {
  VisualWorkflow,
  WorkflowRow,
  WorkflowRunRow,
  WorkflowSettings,
} from "@cognia/plugin-contract/types/workflow/visual"
import { DEFAULT_WORKFLOW_SETTINGS } from "@cognia/plugin-contract/types/workflow/visual"
import { ROOT_FOLDER_ID } from "@/types/workflow/folder"
import { captureDatabaseScope, getDb } from "./schema"
import { recordTombstones } from "./tombstones"
import type { WorkflowMutationResult } from "@/lib/workflow/publish/publication-lifecycle"
export { WorkflowSaveConflictError } from "@/lib/workflow/publish/save-conflict-error"
import {
  ACTIVE_WORKFLOW_RUN_STATUSES,
  isActiveWorkflowRunStatus,
} from "@/lib/workflow/runtime/run-admission"
import {
  distinctTriggerKinds,
  filterRuns,
  runWindowCutoff,
  summarizeRuns,
  type RunListEntry,
  type RunListFilters,
  type RunListSummary,
} from "@/lib/workflow/runs/run-list-filter"

interface WorkflowProjectionOptions {
  onTriggerRegistration?: (result: WorkflowTriggerProjectionResult) => void
}

export function newWorkflowId(): string {
  return "wf_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

let lastWorkflowWriteMs = 0
function nowMs(): number {
  const now = Date.now()
  lastWorkflowWriteMs = now > lastWorkflowWriteMs ? now : lastWorkflowWriteMs + 1
  return lastWorkflowWriteMs
}

/**
 * Project a committed workflow row into the trigger runtime. Persistence is
 * authoritative: a temporarily unavailable runtime must not roll back the
 * Dexie write, and startup reconciliation will retry the projection.
 */
export async function projectPersistedWorkflowTriggers(
  workflow: VisualWorkflow
): Promise<WorkflowTriggerProjectionResult> {
  try {
    const { projectWorkflowTriggerRegistrations } =
      await import("@/lib/workflow/runtime/reconcile-trigger-registrations")
    return (await projectWorkflowTriggerRegistrations(workflow)) ?? { ok: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    for (const node of workflow.nodes.filter((node) => node.type.startsWith("trigger."))) {
      recordTriggerRegistration({
        workflowId: workflow.id,
        triggerId: node.id,
        status: "failed",
        error: message,
      })
    }
    return { ok: false, error: message }
  }
}

/** Workflows by name: all of them, or the first `limit`. */
export async function listWorkflows(limit = Infinity): Promise<WorkflowRow[]> {
  return getDb().workflows.orderBy("name").limit(limit).toArray()
}

export async function listWorkflowsByUpdated(): Promise<WorkflowRow[]> {
  return getDb().workflows.orderBy("updatedAt").reverse().toArray()
}

export async function listTemplateWorkflows(): Promise<WorkflowRow[]> {
  // IndexedDB doesn't index booleans reliably across browsers — the boolean
  // is in the schema's index list so Dexie tracks the keyPath, but we filter
  // in memory here. Same pattern as `lib/db/prompt-presets.ts` for `isBuiltIn`.
  const rows = await listWorkflowsByUpdated()
  return rows.filter((w) => w.isTemplate)
}

export async function getWorkflow(id: string): Promise<WorkflowRow | undefined> {
  return getDb().workflows.get(id)
}

export type WorkflowDraft = Pick<VisualWorkflow, "name"> &
  Partial<
    Pick<
      VisualWorkflow,
      | "description"
      | "icon"
      | "tags"
      | "nodes"
      | "edges"
      | "settings"
      | "credentials"
      | "viewport"
      | "isTemplate"
      | "folderId"
      | "complexity"
      | "variables"
      | "pinData"
      | "staticData"
      | "interface"
    >
  >

/** The shape {@link createWorkflow} mints, which a client-chosen id must keep. */
const WORKFLOW_ID_PATTERN = /^wf_[A-Za-z0-9_-]{1,96}$/

export interface CreateWorkflowOptions extends WorkflowProjectionOptions {
  /**
   * Create under an id the caller already holds: a paired client creates the
   * row in its mirror first and the Host must create the SAME row, or the
   * client's editor and every save after it point at a workflow the Host does
   * not have. A replay of the same create returns the existing row.
   */
  id?: string
}

/** The row a draft becomes, under `id` or a new one. Nothing is written. */
export function buildWorkflowRow(draft: WorkflowDraft, id = newWorkflowId()): WorkflowRow {
  if (!WORKFLOW_ID_PATTERN.test(id)) {
    throw new Error(`createWorkflow: invalid workflow id ${JSON.stringify(id)}`)
  }
  const now = nowMs()
  return {
    id,
    schemaVersion: 2,
    name: draft.name.trim() || "Untitled workflow",
    description: draft.description,
    icon: draft.icon,
    tags: draft.tags ?? [],
    isTemplate: draft.isTemplate ?? false,
    isBuiltIn: false,
    complexity: draft.complexity,
    folderId: draft.folderId ?? ROOT_FOLDER_ID,
    createdAt: now,
    updatedAt: now,
    nodes: draft.nodes ?? [],
    edges: draft.edges ?? [],
    // ADR-0070: newly-authored workflows default to risk-gated. A
    // complete imported/template draft may explicitly carry true OR false;
    // preserve that authored posture instead of silently turning gating on.
    settings: {
      ...cloneSettings(draft.settings ?? DEFAULT_WORKFLOW_SETTINGS),
      riskGating: draft.settings?.riskGating ?? true,
    },
    credentials: draft.credentials,
    variables: draft.variables,
    pinData: draft.pinData,
    staticData: draft.staticData,
    viewport: draft.viewport ?? { x: 0, y: 0, zoom: 1 },
    interface: draft.interface,
    published: undefined,
  }
}

export async function createWorkflow(
  draft: WorkflowDraft,
  options: CreateWorkflowOptions = {}
): Promise<WorkflowRow> {
  const workflow = buildWorkflowRow(draft, options.id)
  if (options.id !== undefined) {
    const existing = await getDb().workflows.get(options.id)
    if (existing) return existing
  }
  await getDb().workflows.put(workflow)
  const triggerRegistration = await projectPersistedWorkflowTriggers(workflow)
  options.onTriggerRegistration?.(triggerRegistration)
  return workflow
}

export type WorkflowPatch = Partial<
  Omit<
    VisualWorkflow,
    | "id"
    | "createdAt"
    | "updatedAt"
    | "isBuiltIn"
    | "schemaVersion"
    | "interface"
    | "published"
    | "derivedFrom"
    | "readOnly"
  >
>

/**
 * Applies a patch to an existing workflow. The `updatedAt` field is bumped
 * automatically; callers must not pass it manually (otherwise concurrent
 * editors with stale clocks could rewind it).
 */
export async function updateWorkflow(
  id: string,
  patch: WorkflowPatch,
  options: WorkflowProjectionOptions = {}
): Promise<WorkflowRow | undefined> {
  const { updateWorkflowWithPublication } =
    await import("@/lib/workflow/publish/publication-lifecycle")
  const result = await updateWorkflowWithPublication(id, patch, nowMs())
  if (!result) return undefined
  const triggerRegistration = await projectPersistedWorkflowTriggers(result.workflow)
  options.onTriggerRegistration?.(triggerRegistration)
  return result.workflow
}

/**
 * Replaces the full workflow row. Used by the editor's "Save" action where the
 * whole graph round-trips. Refuses to write if the id doesn't already exist
 * (use `createWorkflow` for new rows). Bumps `updatedAt`.
 */
export async function replaceWorkflow(
  workflow: VisualWorkflow,
  options?: { expectedUpdatedAt?: number; recovery?: WorkflowUnsavedEditsRow }
): Promise<WorkflowMutationResult & { triggerRegistration: WorkflowTriggerProjectionResult }> {
  const result = await commitWorkflowDefinition(workflow, options)
  const triggerRegistration = await projectPersistedWorkflowTriggers(result.workflow)
  return { ...result, triggerRegistration }
}

export async function commitWorkflowDefinition(
  workflow: VisualWorkflow,
  options?: { expectedUpdatedAt?: number; recovery?: WorkflowUnsavedEditsRow }
): Promise<WorkflowMutationResult> {
  const scope = captureDatabaseScope()
  const { replaceWorkflowWithPublication } =
    await import("@/lib/workflow/publish/publication-lifecycle")
  scope.assertActive()
  const db = getDb()
  const result = await db.transaction(
    "rw",
    db.workflows,
    db.skills,
    db.workflowUnsavedEdits,
    async () => {
      scope.assertActive()
      const saved = await replaceWorkflowWithPublication(workflow, nowMs(), {
        expectedUpdatedAt: options?.expectedUpdatedAt,
        monotonic: true,
      })
      if (saved && options?.recovery) await deleteUnsavedEdits(workflow.id, options.recovery, db)
      scope.assertActive()
      return saved
    }
  )
  scope.assertActive()
  if (!result) {
    throw new Error(`Workflow ${workflow.id} not found`)
  }
  return result
}

/** Query options for {@link listWorkflowRuns}. */
export interface WorkflowRunQuery {
  /** Restrict to a single workflow's runs. Omit for all runs. */
  workflowId?: string
  /** Page size (default 50). */
  limit?: number
  /** Rows to skip from the newest-first ordering (default 0). */
  offset?: number
}

/**
 * Paginated, newest-first listing of workflow runs. Extracted from the inline
 * query in `components/workflow/library/recent-runs-feed.tsx` so the Companion
 * API `workflow_run_list` RPC can reuse the same read.
 */
export async function listWorkflowRuns(query: WorkflowRunQuery = {}): Promise<WorkflowRunRow[]> {
  const { workflowId, limit = 50, offset = 0 } = query
  const db = getDb()
  if (workflowId) {
    return db.transaction("r", db.workflowRuns, async () => {
      const scoped = db.workflowRuns.where("workflowId").equals(workflowId)
      if (Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(limit) && limit > 0) {
        const ordered = db.workflowRuns
          .where("[workflowId+startedAt]")
          .between([workflowId, Dexie.minKey], [workflowId, Dexie.maxKey], true, true)
        // A legacy row without startedAt is absent from the compound index.
        // Count keys in the same snapshot before paging, so it cannot vanish.
        const [total, indexed] = await Promise.all([scoped.count(), ordered.count()])
        if (total === indexed) return ordered.reverse().offset(offset).limit(limit).toArray()
      }
      // Preserve the old stable sort and Array.slice behavior for legacy rows
      // and nonstandard page values (negative, fractional, or unbounded).
      const rows = await scoped.sortBy("startedAt")
      rows.reverse()
      return rows.slice(offset, offset + limit)
    })
  }
  return db.workflowRuns.orderBy("startedAt").reverse().offset(offset).limit(limit).toArray()
}

/**
 * The workflow is deleted and nothing can start it any more, but something it
 * left behind could not be cleared away. {@link finishWorkflowDeletion} does
 * that part again.
 */
export class WorkflowCleanupError extends Error {
  constructor(
    readonly workflow: WorkflowRow,
    readonly failures: readonly unknown[]
  ) {
    super(
      failures.map((error) => (error instanceof Error ? error.message : String(error))).join("; "),
      { cause: failures[0] }
    )
    this.name = "WorkflowCleanupError"
  }
}

/**
 * Delete a workflow, take it offline in every environment and stop what it has
 * running. Throws {@link WorkflowCleanupError} when the row is gone but its
 * clean-up is not complete; any other error means nothing was deleted.
 */
export async function deleteWorkflow(id: string): Promise<void> {
  const existing = await getDb().workflows.get(id)
  if (existing?.isBuiltIn) {
    throw new Error("Built-in workflows cannot be deleted. Duplicate first.")
  }
  const { deleteWorkflowWithPublication } =
    await import("@/lib/workflow/publish/publication-lifecycle")
  await deleteWorkflowWithPublication(id)
  if (existing) await finishWorkflowDeletion(existing)
}

/**
 * Clear away what a deleted workflow leaves behind. Every step is tried, and
 * every step may be repeated: one that failed must not keep the others from
 * running, and running them again finds nothing left to do.
 */
export async function finishWorkflowDeletion(workflow: WorkflowRow): Promise<void> {
  const steps: Array<() => Promise<unknown>> = [
    async () => {
      const { unsyncWorkflowTriggers } = await import("@/lib/workflow/runtime/webhook-bridge")
      await unsyncWorkflowTriggers(workflow)
    },
    async () => {
      const { stopWorkflowRuns } = await import("@/lib/workflow/runtime/stop-workflow-runs")
      await stopWorkflowRuns(workflow.id, "The workflow was deleted")
    },
    async () => {
      const { deleteSubscriptionsForWorkflow } = await import("./workflow-fanout-subscriptions")
      await deleteSubscriptionsForWorkflow(workflow.id)
    },
    async () => {
      const { workflowUnsavedEdits, workflowViewportBookmarks } = getDb()
      await workflowUnsavedEdits.delete(workflow.id)
      await workflowViewportBookmarks.where("workflowId").equals(workflow.id).delete()
    },
    async () => {
      const { forgetTargets } = await import("@/lib/workflow/runtime/target-grants")
      await forgetTargets({ workflowId: workflow.id })
    },
    // A run that is still stopping keeps its row until it has ended.
    () => clearTerminalRunsForWorkflow(workflow.id),
    async () => {
      const { deleteUnusedHttpCredentials } =
        await import("@/lib/workflow/credentials/unused-credentials")
      await deleteUnusedHttpCredentials([workflow])
    },
  ]
  const failures: unknown[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) throw new WorkflowCleanupError(workflow, failures)
}

/**
 * Write a workflow compiled from a playbook (ADR-0254 §2). This is the one
 * write a read-only row accepts: the compiler owns it. The row keeps its
 * creation time, folder and the tags a person added across recompiles, so
 * their filing survives.
 * It refuses to overwrite an ordinary workflow that happens to hold the id.
 */
export async function putDerivedWorkflow(workflow: VisualWorkflow): Promise<WorkflowRow> {
  if (!workflow.derivedFrom || workflow.readOnly !== true) {
    throw new Error(`putDerivedWorkflow: workflow ${workflow.id} is not a read-only derived row`)
  }
  const db = getDb()
  const stored = await db.workflows.get(workflow.id)
  if (stored && !stored.derivedFrom) {
    throw new Error(
      `putDerivedWorkflow: workflow ${workflow.id} is an ordinary workflow; refusing to overwrite it`
    )
  }
  const row: VisualWorkflow = {
    ...workflow,
    createdAt: stored?.createdAt ?? workflow.createdAt,
    folderId: stored?.folderId ?? workflow.folderId ?? ROOT_FOLDER_ID,
    tags: [...new Set([...(workflow.tags ?? []), ...(stored?.tags ?? [])])],
  }
  await db.workflows.put(row)
  await projectPersistedWorkflowTriggers(row)
  return row
}

/**
 * Returns workflows the library page should show as "yours" (excludes
 * templates and built-ins). Callers that want every workflow should use
 * `listWorkflows()` directly.
 */
export async function listUserWorkflows(): Promise<WorkflowRow[]> {
  const all = await listWorkflowsByUpdated()
  return all.filter((w) => !w.isTemplate && !w.isBuiltIn)
}

/**
 * Bulk seed built-in templates. Idempotent — uses stable ids so reseeding
 * never duplicates rows. Built-in rows are protected from `deleteWorkflow`.
 *
 * The actual template content is owned by `lib/workflow/definition/seed.ts`,
 * which is the single source of truth for the bundled gallery. This function
 * is the database-write half of that module.
 */
export async function seedBuiltInWorkflows(builtIns: VisualWorkflow[]): Promise<void> {
  if (builtIns.length === 0) return
  const db = getDb()
  // Carry forward isBuiltIn=true so the protection in deleteWorkflow stays.
  const stamped = builtIns.map((w) => ({
    ...w,
    isBuiltIn: true,
  }))
  await db.workflows.bulkPut(stamped)
}

/**
 * Clone nested settings values so a new workflow never aliases the shared
 * default object.
 */
function cloneSettings(s: WorkflowSettings): WorkflowSettings {
  return {
    ...s,
    retryDefaults: { ...s.retryDefaults },
    onFailure: s.onFailure ? { ...s.onFailure } : undefined,
  }
}

// ── Library organization (ADR-0011 library upgrade) ──────────────────────────

/**
 * Workflows directly in a folder, the root also holding those whose folder is
 * not here: a paired client's folder and what it files in it reach the Host
 * separately, and a folder can be deleted on one side while the other files
 * into it. Unsorted: the library store applies the user's chosen sort.
 */
export async function listWorkflowsInFolder(folderId: string): Promise<WorkflowRow[]> {
  const { workflows, workflowFolders } = getDb()
  const filed = workflows.where("folderId")
  return folderId === ROOT_FOLDER_ID
    ? filed.noneOf(await workflowFolders.toCollection().primaryKeys()).toArray()
    : filed.equals(folderId).toArray()
}

/**
 * Where a workflow sits in the library. It organises the library and is not
 * part of the graph, so it can be changed on a read-only derived row too
 * (ADR-0254); such a row's compiled tags come back on the next compile.
 */
export type WorkflowPlacement = Pick<WorkflowPatch, "folderId" | "tags">

/**
 * File or tag workflows in one transaction, so a live query re-renders once.
 * A function decides per row; undefined leaves that row alone. Answers with
 * the rows it changed.
 */
export async function organizeWorkflows(
  ids: readonly string[],
  change: WorkflowPlacement | ((row: WorkflowRow) => WorkflowPlacement | undefined)
): Promise<{ row: WorkflowRow; placement: WorkflowPlacement }[]> {
  const db = getDb()
  return db.transaction("rw", db.workflows, async () => {
    const updatedAt = nowMs()
    const changed: { row: WorkflowRow; placement: WorkflowPlacement }[] = []
    for (const stored of await db.workflows.bulkGet([...ids])) {
      const placement = stored && (typeof change === "function" ? change(stored) : change)
      if (!placement) continue
      const row = { ...stored, ...placement, updatedAt }
      await db.workflows.put(row)
      changed.push({ row, placement })
    }
    return changed
  })
}

/**
 * Runs per workflow, counted on the `workflowId` index. Callers read it through
 * a live query keyed on the workflows they show, which recounts when those or
 * their runs change.
 */
export async function getRunCounts(ids: string[]): Promise<Map<string, number>> {
  const { workflowRuns } = getDb()
  return new Map(
    await Promise.all(
      ids.map(
        async (id) => [id, await workflowRuns.where("workflowId").equals(id).count()] as const
      )
    )
  )
}

/**
 * Ids of workflows whose runs include a failure at or after `sinceMs`. Powers
 * the library's "recently failed" status filter. The index key names the
 * workflow, so no run row (each holds a whole workflow snapshot) is read.
 */
export async function getRecentlyFailedWorkflowIds(sinceMs: number): Promise<Set<string>> {
  const keys = (await getDb()
    .workflowRuns.where("[status+startedAt+workflowId]")
    .between(["failed", sinceMs, Dexie.minKey], ["failed", Dexie.maxKey, Dexie.maxKey])
    .keys()) as unknown as Array<[string, number, string]>
  return new Set(keys.map(([, , workflowId]) => workflowId))
}

export interface DeadLetterPage {
  /** The newest `limit` runs. */
  rows: WorkflowRunRow[]
  /** How many there are in all. */
  total: number
}

/**
 * Dead-letter queue: the failed runs of a workflow the user has not dismissed,
 * newest first. Index keys answer which runs those are, so a long history of
 * dismissed failures costs keys, and only the rows shown are read.
 */
export async function listDeadLetters(workflowId: string, limit: number): Promise<DeadLetterPage> {
  const { workflowRuns } = getDb()
  const [failed, dismissed] = await Promise.all([
    workflowRuns
      .where("[workflowId+status+startedAt]")
      .between([workflowId, "failed", Dexie.minKey], [workflowId, "failed", Dexie.maxKey])
      .reverse()
      .primaryKeys(),
    workflowRuns
      .where("[workflowId+acknowledgedAt]")
      .between([workflowId, Dexie.minKey], [workflowId, Dexie.maxKey])
      .primaryKeys(),
  ])
  const hidden = new Set(dismissed)
  const open = failed.filter((id) => !hidden.has(id))
  const rows = await workflowRuns.bulkGet(open.slice(0, limit))
  return { rows: rows.filter((row) => row !== undefined), total: open.length }
}

/** Dismiss a failed run from the dead-letter list (stamps `acknowledgedAt`). */
export async function acknowledgeRun(runId: string): Promise<void> {
  await getDb().workflowRuns.update(runId, { acknowledgedAt: nowMs() })
}

/** Fetch a single run row by id (for the TUI run-replay/inspect path). */
export async function getWorkflowRun(id: string): Promise<WorkflowRunRow | undefined> {
  return getDb().workflowRuns.get(id)
}

export class ActiveWorkflowRunDeleteError extends Error {
  readonly code = "active_workflow_run"

  constructor(readonly runIds: string[]) {
    super(
      `Cannot delete active workflow run(s) (${runIds.join(", ")}); cancel or wait for completion first.`
    )
    this.name = "ActiveWorkflowRunDeleteError"
  }
}

export interface WorkflowRunDeleteOutcome {
  deletedIds: string[]
  skippedActiveIds: string[]
}

export interface WorkflowRunClearOutcome {
  deletedCount: number
  skippedActiveCount: number
}

/**
 * Delete what finished runs left: their rows, logs and waits. An event a wait
 * claimed but was not decided by goes back to whoever waits for it next: the
 * claim names a wait that is no longer there to ask.
 */
async function deleteFinishedRuns(select: () => Promise<string[]>): Promise<string[]> {
  const db = getDb()
  return db.transaction(
    "rw",
    [
      db.workflowRuns,
      db.workflowRunEvents,
      db.workflowWaitpoints,
      db.workflowWaitEvents,
      db.syncTombstones,
    ],
    async () => {
      const runIds = await select()
      if (runIds.length === 0) return runIds
      const waits = await db.workflowWaitpoints.where("runId").anyOf(runIds).toArray()
      const usedEventIds = new Set(waits.map(({ resolution }) => resolution?.eventId))
      const claimed = await db.workflowWaitEvents
        .where("consumedByWaitpointId")
        .anyOf(waits.map(({ id }) => id))
        .toArray()
      await db.workflowWaitEvents.bulkPut(
        claimed
          .filter(({ id }) => !usedEventIds.has(id))
          .map(({ consumedByWaitpointId: _claim, consumedAt: _at, ...free }) => free)
      )
      await db.workflowWaitpoints.bulkDelete(waits.map(({ id }) => id))
      await db.workflowRunEvents.where("runId").anyOf(runIds).delete()
      // Paired clients mirror `workflowRuns` for the runs feed and hear about a
      // deleted run only through this tombstone.
      await recordTombstones("workflowRuns", runIds)
      await db.workflowRuns.bulkDelete(runIds)
      return runIds
    }
  )
}

/**
 * Delete the finished runs among `runIds`. An active one is kept and named:
 * deleting it would take its crash recovery and free its concurrency slot
 * (R02-01, R02-04).
 */
export async function deleteTerminalWorkflowRuns(
  runIds: string[]
): Promise<WorkflowRunDeleteOutcome> {
  const skippedActiveIds: string[] = []
  const deletedIds = await deleteFinishedRuns(async () => {
    const rows = await getDb().workflowRuns.bulkGet([...new Set(runIds)])
    const found = rows.filter((row) => row !== undefined)
    skippedActiveIds.push(
      ...found.filter((row) => isActiveWorkflowRunStatus(row.status)).map(({ id }) => id)
    )
    return found.filter((row) => !isActiveWorkflowRunStatus(row.status)).map(({ id }) => id)
  })
  return { deletedIds, skippedActiveIds }
}

/** Delete one finished run. An unknown id is a no-op; an active run is refused. */
export async function deleteWorkflowRun(runId: string): Promise<void> {
  const { skippedActiveIds } = await deleteTerminalWorkflowRuns([runId])
  if (skippedActiveIds.length > 0) throw new ActiveWorkflowRunDeleteError(skippedActiveIds)
}

/** Delete every finished run of a workflow; the active ones stay (R02-01). */
export async function clearTerminalRunsForWorkflow(
  workflowId: string
): Promise<WorkflowRunClearOutcome> {
  let skippedActiveCount = 0
  const deletedIds = await deleteFinishedRuns(async () => {
    const { workflowRuns } = getDb()
    const [all, ...active] = await Promise.all([
      workflowRuns.where("workflowId").equals(workflowId).primaryKeys(),
      ...ACTIVE_WORKFLOW_RUN_STATUSES.map((status) =>
        workflowRuns.where("[workflowId+status]").equals([workflowId, status]).primaryKeys()
      ),
    ])
    const activeIds = new Set(active.flat())
    skippedActiveCount = activeIds.size
    return all.filter((id) => !activeIds.has(id))
  })
  return { deletedCount: deletedIds.length, skippedActiveCount }
}

interface WorkflowRunListQuery {
  workflowId: string
  filters: RunListFilters
  now: number
}

/**
 * Every run of a workflow as the list counts and filters it, newest first. A
 * row holds a whole workflow snapshot, so a finished run is read from the keys
 * of an index and only the few others from their rows.
 */
async function readRunListEntries(workflowId: string): Promise<RunListEntry[]> {
  const { workflowRuns } = getDb()
  const entries = new Map<string, RunListEntry>()
  const [ids] = await Promise.all([
    workflowRuns.where("workflowId").equals(workflowId).primaryKeys(),
    workflowRuns
      .where("[workflowId+startedAt+completedAt+status+triggerKind]")
      .between([workflowId], [workflowId, Dexie.maxKey])
      .eachKey((key, { primaryKey: id }) => {
        const [, startedAt, completedAt, status, triggerKind] = key as unknown as [
          string,
          number,
          number,
          RunListEntry["status"],
          RunListEntry["triggerKind"],
        ]
        entries.set(id, { id, startedAt, completedAt, status, triggerKind })
      }),
  ])
  const unfinished = await workflowRuns.bulkGet(ids.filter((id) => !entries.has(id)))
  for (const run of unfinished) if (run) entries.set(run.id, run)
  return [...entries.values()].sort(
    (a, b) => b.startedAt - a.startedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  )
}

/** The runs a status and a time window select, answered by an index alone. */
function runsInIndexRange({ workflowId, filters, now }: WorkflowRunListQuery) {
  const cutoff = runWindowCutoff(filters.window, now)
  const since = cutoff === Number.NEGATIVE_INFINITY ? Dexie.minKey : cutoff
  const { workflowRuns } = getDb()
  return filters.status === "all"
    ? workflowRuns
        .where("[workflowId+startedAt]")
        .between([workflowId, since], [workflowId, Dexie.maxKey], true, true)
    : workflowRuns
        .where("[workflowId+status+startedAt]")
        .between(
          [workflowId, filters.status, since],
          [workflowId, filters.status, Dexie.maxKey],
          true,
          true
        )
}

export interface WorkflowRunListPageResult {
  visible: WorkflowRunRow[]
  totalForWorkflow: number
  matchedTotal: number
}

/**
 * One page of the run list, newest first, and how many runs match in all. Only
 * the rows it shows are read. What the list says about the history as a whole
 * comes from {@link summarizeWorkflowRunHistory}.
 */
export async function queryWorkflowRunListPage(
  input: WorkflowRunListQuery & { limit: number }
): Promise<WorkflowRunListPageResult> {
  const { workflowId, filters, now } = input
  const limit = Math.max(1, input.limit)
  const { workflowRuns } = getDb()
  return getDb().transaction("r", workflowRuns, async () => {
    const totalForWorkflow = await workflowRuns.where("workflowId").equals(workflowId).count()
    if (filters.triggerKind === "all" && filters.query.trim() === "") {
      const [visible, matchedTotal] = await Promise.all([
        runsInIndexRange(input).reverse().limit(limit).toArray(),
        runsInIndexRange(input).count(),
      ])
      return { visible, totalForWorkflow, matchedTotal }
    }
    const matched = filterRuns(await readRunListEntries(workflowId), filters, now)
    const rows = await workflowRuns.bulkGet(matched.slice(0, limit).map(({ id }) => id))
    return {
      visible: rows.filter((row) => row !== undefined),
      totalForWorkflow,
      matchedTotal: matched.length,
    }
  })
}

export interface WorkflowRunHistorySummary {
  /** Over every run the filters match, however many the list shows. */
  summary: RunListSummary
  /** Every trigger kind in the workflow's history, whatever the filters. */
  triggerKinds: string[]
}

export async function summarizeWorkflowRunHistory({
  workflowId,
  filters,
  now,
}: WorkflowRunListQuery): Promise<WorkflowRunHistorySummary> {
  const { workflowRuns } = getDb()
  const entries = await getDb().transaction("r", workflowRuns, () => readRunListEntries(workflowId))
  return {
    summary: summarizeRuns(filterRuns(entries, filters, now)),
    triggerKinds: distinctTriggerKinds(entries),
  }
}

/** Load every run matching the active filters (used on-demand by Export). */
export async function listFilteredWorkflowRuns({
  workflowId,
  filters,
  now,
}: WorkflowRunListQuery): Promise<WorkflowRunRow[]> {
  const { workflowRuns } = getDb()
  return getDb().transaction("r", workflowRuns, async () => {
    const matched = filterRuns(await readRunListEntries(workflowId), filters, now)
    const rows = await workflowRuns.bulkGet(matched.map(({ id }) => id))
    return rows.filter((row) => row !== undefined)
  })
}

const MAX_CHILD_RUNS_LISTED = 200

/** The workflow runs `parentRunId` started, oldest first. */
export async function listChildWorkflowRuns(parentRunId: string): Promise<WorkflowRunRow[]> {
  const children = await getDb()
    .workflowRuns.where("lineage.parentRunId")
    .equals(parentRunId)
    .limit(MAX_CHILD_RUNS_LISTED)
    .toArray()
  return children.sort((a, b) => a.startedAt - b.startedAt)
}

/**
 * Map each workflow id → the status of its most-recent run (by `startedAt`).
 * Ids with no runs are omitted. Powers the library card "last run" badge. Uses
 * the `[workflowId+startedAt]` compound index to read just the newest row.
 */
export async function getLastRunStatuses(
  ids: string[]
): Promise<Map<string, WorkflowRunRow["status"]>> {
  const out = new Map<string, WorkflowRunRow["status"]>()
  if (ids.length === 0) return out
  const db = getDb()
  await Promise.all(
    ids.map(async (id) => {
      const latest = await db.workflowRuns
        .where("[workflowId+startedAt]")
        .between([id, 0], [id, Number.MAX_SAFE_INTEGER])
        .last()
      if (latest) out.set(id, latest.status)
    })
  )
  return out
}
