/**
 * Cross-workflow unified approvals operations query & summary layer (Gap 6).
 *
 * Joins `workflowWaitpoints` (kinds `approval` and `risk_gate`, both pending
 * and historical) with live native pending approvals and batched `workflows`
 * metadata so operators can triage, filter, and resolve approvals across every
 * workflow from one operations console with zero N+1 queries.
 */

import { getDb } from "@/lib/db/schema"
import type {
  WorkflowWaitpoint,
  WorkflowWaitpointStatus,
} from "@cognia/plugin-contract/types/workflow/waitpoint"
import { listPendingApprovals } from "./approval-registry"

export type ApprovalKind = "approval" | "risk_gate"
export type ApprovalUrgency = "expired" | "expiring-soon" | "normal" | "none"

export interface WorkflowApprovalRecord {
  id: string
  kind: ApprovalKind
  status: WorkflowWaitpointStatus
  runId: string
  workflowId: string
  workflowName: string
  stepId: string
  title: string
  message?: string
  createdAt: number
  updatedAt: number
  expiresAt?: number
  urgency: ApprovalUrgency
  resolution?: WorkflowWaitpoint["resolution"]
}

export interface WorkflowApprovalFilter {
  status?: WorkflowWaitpointStatus | "all"
  kind?: ApprovalKind | "all"
  workflowId?: string | "all"
  query?: string
}

export interface WorkflowApprovalSummary {
  pending: number
  expiringSoon: number
  riskGates: number
  decidedToday: number
}

const EXPIRING_SOON_WINDOW_MS = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

export function computeApprovalUrgency(
  status: WorkflowWaitpointStatus,
  expiresAt: number | undefined,
  now = Date.now()
): ApprovalUrgency {
  if (status !== "pending") return "none"
  if (expiresAt === undefined) return "normal"
  if (expiresAt <= now) return "expired"
  if (expiresAt - now <= EXPIRING_SOON_WINDOW_MS) return "expiring-soon"
  return "normal"
}

/**
 * Load approval & risk-gate records across all workflows, merged with live
 * native pending rows and enriched with workflow names via batched `bulkGet`.
 */
export async function listWorkflowApprovalRecords(
  filter: WorkflowApprovalFilter = {},
  now = Date.now()
): Promise<WorkflowApprovalRecord[]> {
  const db = getDb()
  // Refresh native pending rows into Dexie (best-effort) before reading full history.
  try {
    await listPendingApprovals()
  } catch {
    // Non-Tauri or offline fallback reads local Dexie rows directly.
  }

  const targetKinds: ApprovalKind[] =
    filter.kind && filter.kind !== "all" ? [filter.kind] : ["approval", "risk_gate"]
  const hasSpecificStatus = Boolean(filter.status && filter.status !== "all")
  const allRows = hasSpecificStatus
    ? await db.workflowWaitpoints
        .where("[kind+status]")
        .anyOf(targetKinds.map((kind) => [kind, filter.status!]))
        .toArray()
    : (
        await Promise.all(
          targetKinds.map((kind) => db.workflowWaitpoints.where("kind").equals(kind).toArray())
        )
      ).flat()

  const uniqueWorkflowIds = [...new Set(allRows.map((row) => row.workflowId))]
  const workflowRows =
    uniqueWorkflowIds.length > 0 ? await db.workflows.bulkGet(uniqueWorkflowIds) : []
  const workflowNameById = new Map<string, string>()
  uniqueWorkflowIds.forEach((id, index) => {
    const wf = workflowRows[index]
    if (wf?.name) workflowNameById.set(id, wf.name)
  })

  const normalizedQuery = filter.query?.trim().toLocaleLowerCase() ?? ""

  const records: WorkflowApprovalRecord[] = allRows.map((row) => {
    const kind: ApprovalKind = row.kind === "risk_gate" ? "risk_gate" : "approval"
    return {
      id: row.id,
      kind,
      status: row.status,
      runId: row.runId,
      workflowId: row.workflowId,
      workflowName: workflowNameById.get(row.workflowId) ?? row.workflowId,
      stepId: row.stepId,
      title: row.title ?? "Approval required",
      ...(row.message ? { message: row.message } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ...(row.expiresAt !== undefined ? { expiresAt: row.expiresAt } : {}),
      urgency: computeApprovalUrgency(row.status, row.expiresAt, now),
      ...(row.resolution ? { resolution: row.resolution } : {}),
    }
  })

  const filtered = records.filter((record) => {
    if (filter.status && filter.status !== "all" && record.status !== filter.status) return false
    if (filter.kind && filter.kind !== "all" && record.kind !== filter.kind) return false
    if (
      filter.workflowId &&
      filter.workflowId !== "all" &&
      record.workflowId !== filter.workflowId
    ) {
      return false
    }
    if (normalizedQuery) {
      const haystack = [
        record.title,
        record.message ?? "",
        record.workflowName,
        record.workflowId,
        record.runId,
        record.stepId,
        record.id,
      ]
        .join(" ")
        .toLocaleLowerCase()
      if (!haystack.includes(normalizedQuery)) return false
    }
    return true
  })

  return filtered.sort((left, right) => {
    // Pending always surfaces ahead of decided records; within pending, soonest
    // deadline (or oldest request) comes first. Decided items sort newest first.
    const leftPending = left.status === "pending"
    const rightPending = right.status === "pending"
    if (leftPending !== rightPending) return leftPending ? -1 : 1
    if (leftPending) {
      const leftExp = left.expiresAt ?? Number.MAX_SAFE_INTEGER
      const rightExp = right.expiresAt ?? Number.MAX_SAFE_INTEGER
      if (leftExp !== rightExp) return leftExp - rightExp
      return left.createdAt - right.createdAt
    }
    return right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
  })
}

export function summarizeWorkflowApprovals(
  records: readonly WorkflowApprovalRecord[],
  now = Date.now()
): WorkflowApprovalSummary {
  let pending = 0
  let expiringSoon = 0
  let riskGates = 0
  let decidedToday = 0
  const dayStart = now - DAY_MS

  for (const record of records) {
    if (record.status === "pending") {
      pending += 1
      if (record.urgency === "expiring-soon" || record.urgency === "expired") {
        expiringSoon += 1
      }
      if (record.kind === "risk_gate") {
        riskGates += 1
      }
    } else if ((record.resolution?.resolvedAt ?? record.updatedAt) >= dayStart) {
      decidedToday += 1
    }
  }

  return { pending, expiringSoon, riskGates, decidedToday }
}
