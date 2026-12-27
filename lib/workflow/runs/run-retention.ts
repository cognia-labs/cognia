/**
 * Tiered workflow run history retention (Gap 4).
 *
 * Prunes detailed `workflowRunEvents` on a per-outcome schedule while keeping
 * run summary rows (`workflowRuns`) inspectable and explicitly stamped with
 * `prunedAt`, `prunedTier`, and `prunedEventCount`:
 *   - Succeeded runs: detailed step events retained for 30 days by default
 *     (`settings.retention.successSummaryDays` overrides per workflow).
 *   - Failed / cancelled runs: detailed step events retained for 90 days by
 *     default (`settings.retention.failureDetailDays` overrides per workflow).
 *
 * Safety invariants:
 *   - Never prunes active/non-terminal runs (`pending`, `running`, `waiting`, `paused`).
 *   - Never prunes runs that still have any pending `workflowWaitpoints`.
 *   - Never deletes `workflowRuns` summary rows or already-pruned runs twice.
 */

import { getDb } from "@/lib/db/schema"
import { isActiveWorkflowRunStatus } from "@/lib/workflow/runtime/run-admission"
import type { WorkflowRetentionPolicy, WorkflowRunPrunedTier } from "@/types/workflow/host-fields"
import type { VisualWorkflow, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

export const DEFAULT_SUCCESS_SUMMARY_RETENTION_DAYS = 30
export const DEFAULT_FAILURE_DETAIL_RETENTION_DAYS = 90

const MS_PER_DAY = 24 * 60 * 60 * 1000
const MIN_RETENTION_DAYS = 1
const MAX_RETENTION_DAYS = 3650

export interface ResolvedWorkflowRetentionPolicy {
  successSummaryDays: number
  failureDetailDays: number
}

function clampDays(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.max(MIN_RETENTION_DAYS, Math.min(MAX_RETENTION_DAYS, Math.floor(value)))
}

export function resolveWorkflowRetentionPolicy(
  workflow?: Pick<VisualWorkflow, "settings">
): ResolvedWorkflowRetentionPolicy {
  const raw: WorkflowRetentionPolicy | undefined = workflow?.settings?.retention
  return {
    successSummaryDays: clampDays(raw?.successSummaryDays, DEFAULT_SUCCESS_SUMMARY_RETENTION_DAYS),
    failureDetailDays: clampDays(raw?.failureDetailDays, DEFAULT_FAILURE_DETAIL_RETENTION_DAYS),
  }
}

export interface TieredRetentionPruneResult {
  prunedRuns: number
  removedEvents: number
}

function tierForRun(run: WorkflowRunRow): WorkflowRunPrunedTier {
  return run.status === "failed" || run.status === "cancelled"
    ? "failure-detail"
    : "success-summary"
}

/**
 * Prune expired detailed step events across workflows using tiered per-outcome
 * retention while sparing active runs, pending waitpoints, and run summaries.
 */
export async function pruneWorkflowRunHistoryTiered(
  now = Date.now()
): Promise<TieredRetentionPruneResult> {
  const db = getDb()
  const [workflows, pendingWaitpoints] = await Promise.all([
    db.workflows.toArray(),
    db.workflowWaitpoints.where("status").equals("pending").toArray(),
  ])

  const policyByWorkflow = new Map<string, ResolvedWorkflowRetentionPolicy>()
  let shortestDays = Math.min(
    DEFAULT_SUCCESS_SUMMARY_RETENTION_DAYS,
    DEFAULT_FAILURE_DETAIL_RETENTION_DAYS
  )
  for (const workflow of workflows) {
    const policy = resolveWorkflowRetentionPolicy(workflow)
    policyByWorkflow.set(workflow.id, policy)
    shortestDays = Math.min(shortestDays, policy.successSummaryDays, policy.failureDetailDays)
  }

  const protectedRunIds = new Set(pendingWaitpoints.map((wp) => wp.runId))
  const upperCutoff = now - shortestDays * MS_PER_DAY
  // Stream through `completedAt` via `.each()` so already-pruned historical
  // runs (carrying full `workflowSnapshot` + `output`) are never accumulated in RAM.
  const eligible: Array<{ id: string; tier: ReturnType<typeof tierForRun> }> = []
  await db.workflowRuns
    .where("completedAt")
    .below(upperCutoff)
    .each((run) => {
      if (run.completedAt === undefined) return
      if (isActiveWorkflowRunStatus(run.status)) return
      if (protectedRunIds.has(run.id)) return
      if (run.prunedAt !== undefined) return
      const policy =
        policyByWorkflow.get(run.workflowId) ?? resolveWorkflowRetentionPolicy(run.workflowSnapshot)
      const tier = tierForRun(run)
      const days = tier === "success-summary" ? policy.successSummaryDays : policy.failureDetailDays
      if (run.completedAt >= now - days * MS_PER_DAY) return
      eligible.push({ id: run.id, tier })
    })

  let prunedRuns = 0
  let removedEvents = 0

  for (const { id, tier } of eligible) {
    // The events and the note that they are gone are one write: a run whose log
    // went without it would read as one that never logged anything.
    const removed = await db.transaction("rw", db.workflowRuns, db.workflowRunEvents, async () => {
      const run = await db.workflowRuns.get(id)
      if (!run || isActiveWorkflowRunStatus(run.status) || run.prunedAt !== undefined) return null
      const prunedEventCount = await db.workflowRunEvents.where("runId").equals(id).delete()
      await db.workflowRuns.update(id, { prunedAt: now, prunedTier: tier, prunedEventCount })
      return prunedEventCount
    })
    if (removed === null) continue
    prunedRuns += 1
    removedEvents += removed
  }

  return { prunedRuns, removedEvents }
}
