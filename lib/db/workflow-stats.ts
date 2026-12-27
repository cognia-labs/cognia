/**
 * The library's overview. Production runs are counted from index keys, because
 * a run row holds a whole workflow snapshot; a draft or preview run has no
 * deployment and is absent from that index.
 */

import Dexie from "dexie"

import { getDb } from "./schema"

const DAY_MS = 24 * 60 * 60 * 1000

export interface ProductionRunStats {
  /** Production runs that succeeded or failed in the last 7 days. */
  finished7d: number
  /** The share of `finished7d` that succeeded; null when there are none. */
  successRate: number | null
  /** Production runs that failed since 00:00 local time, whenever they started. */
  failedToday: number
}

/**
 * A run another run started counts with the run that started it: its failure is
 * that run's failure, and a draft may have started it.
 */
export async function getProductionRunStats(now: number): Promise<ProductionRunStats> {
  const db = getDb()
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  return db.transaction("r", db.workflowRuns, db.workflowDeployments, async () => {
    const [production, childIds] = await Promise.all([
      db.workflowDeployments.where("environment").equals("production").primaryKeys(),
      db.workflowRuns.where("lineage.parentRunId").above("").primaryKeys(),
    ])
    const isProduction = new Set(production)
    const isChild = new Set(childIds)
    let succeeded = 0
    let failed = 0
    let failedToday = 0
    await db.workflowRuns
      .where("[completedAt+deploymentId+status]")
      .between([now - 7 * DAY_MS], [Dexie.maxKey])
      .eachKey((key, { primaryKey }) => {
        const [completedAt, deploymentId, status] = key as unknown as [number, string, string]
        if (!isProduction.has(deploymentId) || isChild.has(primaryKey)) return
        if (status === "succeeded") succeeded += 1
        if (status !== "failed") return
        failed += 1
        if (completedAt >= today.getTime()) failedToday += 1
      })
    const finished7d = succeeded + failed
    return {
      finished7d,
      successRate: finished7d === 0 ? null : succeeded / finished7d,
      failedToday,
    }
  })
}

export interface WorkflowInventory {
  /** Workflows with an active production deployment. */
  deployed: number
  /** The other workflows. Templates are neither. */
  drafts: number
}

export async function getWorkflowInventory(): Promise<WorkflowInventory> {
  const db = getDb()
  const [workflows, deployments] = await db.transaction(
    "r",
    db.workflows,
    db.workflowDeployments,
    () =>
      Promise.all([
        db.workflows.toArray(),
        db.workflowDeployments.where("environment").equals("production").toArray(),
      ])
  )
  const live = new Set(
    deployments.filter(({ status }) => status === "active").map(({ workflowId }) => workflowId)
  )
  const own = workflows.filter(({ isTemplate }) => !isTemplate)
  const deployed = own.filter(({ id }) => live.has(id)).length
  return { deployed, drafts: own.length - deployed }
}
