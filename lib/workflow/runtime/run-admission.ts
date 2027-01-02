import { type CogniaDB, getDb } from "@/lib/db/schema"
import {
  type ResolvedWorkflowDeployment,
  resolveWorkflowDeployment,
} from "@/lib/db/workflow-deployments"
import type {
  WorkflowDependencyLock,
  WorkflowVersion,
} from "@cognia/plugin-contract/types/workflow/deployment"
import { deriveWorkflowDependencyManifest } from "../versioning/version-snapshot"
import type { WorkflowOverflowPolicy } from "@/types/workflow/host-fields"
import type { RunStatus, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

/** Non-terminal statuses that still hold concurrency capacity and recovery state. */
export const ACTIVE_WORKFLOW_RUN_STATUSES: readonly RunStatus[] = [
  "pending",
  "running",
  "waiting",
  "paused",
]

const SLOT_ONLY_STATUSES: readonly RunStatus[] = ["running", "waiting", "paused"]

const ACTIVE_WORKFLOW_RUN_STATUS_SET: ReadonlySet<string> = new Set(ACTIVE_WORKFLOW_RUN_STATUSES)

export const DEFAULT_MAX_QUEUE_DEPTH = 20

export function isActiveWorkflowRunStatus(status: RunStatus | string): boolean {
  return ACTIVE_WORKFLOW_RUN_STATUS_SET.has(status)
}

export class WorkflowRunCapacityError extends Error {
  readonly code = "workflow_concurrency_limit"

  constructor(
    readonly workflowId: string,
    readonly limit: number
  ) {
    super(
      `Workflow ${workflowId} already has ${limit} active runs; wait for one to finish before starting another.`
    )
    this.name = "WorkflowRunCapacityError"
  }
}

export class WorkflowRunQueueFullError extends Error {
  readonly code = "workflow_queue_full"

  constructor(
    readonly workflowId: string,
    readonly limit: number,
    readonly maxQueueDepth: number
  ) {
    super(
      `Workflow ${workflowId} concurrency limit (${limit}) and queue depth (${maxQueueDepth}) are full.`
    )
    this.name = "WorkflowRunQueueFullError"
  }
}

/** Admission refusals that say the workflow is full now, not that it cannot run. */
export function isWorkflowFullCode(code: unknown): boolean {
  return code === "workflow-concurrency-limit" || code === "workflow-queue-full"
}

export type WorkflowCapacityDecision =
  | { outcome: "admit"; active: number; queued: number }
  | { outcome: "queue"; active: number; queued: number; queuePosition: number }

/**
 * How busy this Host is with a workflow: every run that has not ended. Queued
 * runs count, since each of them takes a slot before new work does. A new run
 * starts at once only while this is below the workflow's concurrency.
 */
export async function countUnfinishedWorkflowRuns(workflowId: string): Promise<number> {
  const table = getDb().workflowRuns
  const counts = await Promise.all(
    ACTIVE_WORKFLOW_RUN_STATUSES.map((status) =>
      table.where("[workflowId+status]").equals([workflowId, status]).count()
    )
  )
  return counts.reduce((sum, count) => sum + count, 0)
}

/** Ids of the runs of a workflow that have not ended. Reads index keys only. */
export async function unfinishedWorkflowRunIds(workflowId: string): Promise<string[]> {
  const table = getDb().workflowRuns
  const ids = await Promise.all(
    ACTIVE_WORKFLOW_RUN_STATUSES.map((status) =>
      table.where("[workflowId+status]").equals([workflowId, status]).primaryKeys()
    )
  )
  return ids.flat().sort()
}

/** Every run on this Host that has not ended, of any workflow. Finished history rows are never read. */
export async function listUnfinishedWorkflowRuns(): Promise<WorkflowRunRow[]> {
  const runs = await Promise.all(
    ACTIVE_WORKFLOW_RUN_STATUSES.map((status) =>
      getDb().workflowRuns.where("status").equals(status).toArray()
    )
  )
  return runs.flat()
}

/**
 * Count slot-holding active runs and queued pending runs for one workflow via
 * the `[workflowId+status]` compound index (R02-07). Finished history rows are
 * never read. A caller that has read the pending rows in this transaction hands
 * them in: each one carries its workflow's snapshot, so reading them is what
 * counting costs.
 */
export async function countWorkflowRunCapacity(
  workflowId: string,
  pending?: readonly WorkflowRunRow[]
): Promise<{ active: number; queued: number }> {
  const table = getDb().workflowRuns
  const [slotCounts, pendingRows] = await Promise.all([
    Promise.all(
      SLOT_ONLY_STATUSES.map((status) =>
        table.where("[workflowId+status]").equals([workflowId, status]).count()
      )
    ),
    pending ?? table.where("[workflowId+status]").equals([workflowId, "pending"]).toArray(),
  ])
  let activePending = 0
  let queued = 0
  for (const row of pendingRows) {
    if (row.queuedAt !== undefined) queued += 1
    else activePending += 1
  }
  const active = slotCounts.reduce((sum, count) => sum + count, 0) + activePending
  return { active, queued }
}

/**
 * Evaluate admission capacity inside the caller's `workflowRuns` write
 * transaction, honoring per-workflow overflow policy (`reject` vs `queue`).
 *
 * Runs already queued come first: a free slot belongs to them, so a new run is
 * only admitted when enough slots are free for all of them and itself. A caller
 * told to queue must drain the queue afterwards, because the slot it was refused
 * may have been free already.
 */
export async function evaluateWorkflowCapacity(
  workflowId: string,
  limit: number,
  overflow?: WorkflowOverflowPolicy
): Promise<WorkflowCapacityDecision> {
  const { active, queued } = await countWorkflowRunCapacity(workflowId)
  const cap = Math.max(1, limit)
  if (active + queued < cap) {
    return { outcome: "admit", active, queued }
  }
  if (overflow?.mode !== "queue") {
    throw new WorkflowRunCapacityError(workflowId, cap)
  }
  const maxQueueDepth = Math.max(
    1,
    Math.min(100, overflow.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH)
  )
  if (queued >= maxQueueDepth) {
    throw new WorkflowRunQueueFullError(workflowId, cap, maxQueueDepth)
  }
  return { outcome: "queue", active, queued, queuePosition: queued + 1 }
}

/**
 * Must run in the same workflowRuns write transaction as the new row insert.
 * The durable rows arbitrate across editor, published, and resumed processes;
 * a process-local semaphore would let independent callers sharing a DB race.
 *
 * Counts via the existing `[workflowId+status]` compound index (R02-07) so
 * admission stays O(log N) regardless of finished run history depth.
 */
export async function assertWorkflowRunCapacity(workflowId: string, limit: number): Promise<void> {
  await evaluateWorkflowCapacity(workflowId, limit, { mode: "reject" })
}

export class WorkflowDependencyError extends Error {
  constructor(
    readonly code: "dependency-not-deployed" | "dependency-cycle",
    message: string
  ) {
    super(message)
  }
}

/** One resolution per account and environment, shared by every root in an import or admission. */
export function createWorkflowDeploymentGraph(
  db: CogniaDB,
  accountId: string,
  environment: string,
  resolveIndexes?: (version: WorkflowVersion) => Promise<WorkflowDependencyLock["indexes"]>
) {
  const deployments = new Map<string, ResolvedWorkflowDeployment>()
  const locks = new Map<string, WorkflowDependencyLock>()

  async function resolve(workflowId: string) {
    const cached = deployments.get(workflowId)
    if (cached) return cached
    const resolved = await resolveWorkflowDeployment(workflowId, environment, {}, accountId, db)
    if (resolved) deployments.set(workflowId, resolved)
    return resolved
  }

  async function lock(
    version: WorkflowVersion,
    ancestors: ReadonlySet<string> = new Set([version.workflowId])
  ): Promise<WorkflowDependencyLock> {
    const cached = locks.get(version.id)
    if (cached) return cached
    const workflows: WorkflowDependencyLock["workflows"] = {}
    // Older manifests list completion listeners as dependencies. Only calls
    // in the immutable definition require a deployed child.
    const { workflows: calls } = deriveWorkflowDependencyManifest(version.definition)
    for (const { workflowId, nodeId } of calls) {
      const child = await resolve(workflowId)
      if (!child) {
        throw new WorkflowDependencyError(
          "dependency-not-deployed",
          `Subworkflow ${workflowId} used by node ${nodeId} is not deployed`
        )
      }
      if (ancestors.has(workflowId)) {
        throw new WorkflowDependencyError(
          "dependency-cycle",
          `Subworkflow dependency cycle reaches ${workflowId} at node ${nodeId}`
        )
      }
      workflows[nodeId] = {
        workflowId,
        versionId: child.version.id,
        deploymentId: child.deployment.id,
        deploymentRevision: child.deployment.revision,
        dependencyLock: await lock(child.version, new Set([...ancestors, workflowId])),
      }
    }
    const indexes = resolveIndexes ? await resolveIndexes(version) : {}
    const result = { workflows, indexes }
    locks.set(version.id, result)
    return result
  }

  return { resolve, lock }
}
