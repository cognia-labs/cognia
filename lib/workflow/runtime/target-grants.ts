/**
 * The targets a published version may act on when nobody is there to ask.
 *
 * A row says that a version asked for a target, so a person can find it; only
 * `allowedAt` says yes. The answer is for exactly that version and that target:
 * the next version, or another device under the same step, is another row and
 * starts at no. Rows stay on this device, like the things they name.
 */

import { getDb } from "@/lib/db/schema"
import { getWorkflowDeployment } from "@/lib/db/workflow-deployments"
import type { WorkflowStepTarget } from "@cognia/plugin-contract/types/workflow/visual"

export interface WorkflowTargetGrantRow {
  /** `targetGrantId`: one row per version, plugin and target. */
  id: string
  workflowId: string
  versionId: string
  /** The plugin whose step names the target. */
  pluginId: string
  targetId: string
  label: string
  action?: string
  /** When a run last asked for it. */
  askedAt: number
  /** Set while runs nobody watches may act on it. */
  allowedAt?: number
  /** The last run that was refused for want of `allowedAt`. */
  refusedAt?: number
  refusedRunId?: string
}

export interface TargetGrantKey {
  versionId: string
  pluginId: string
  targetId: string
}

export function targetGrantId({ versionId, pluginId, targetId }: TargetGrantKey): string {
  return JSON.stringify([versionId, pluginId, targetId])
}

export async function isTargetGranted(key: TargetGrantKey): Promise<boolean> {
  return (await getDb().workflowTargetGrants.get(targetGrantId(key)))?.allowedAt !== undefined
}

export interface RecordedTarget {
  workflowId: string
  versionId: string
  pluginId: string
  target: WorkflowStepTarget
  /** Set when the run was refused. */
  refusedRunId?: string
}

/**
 * Remember that a version asked for a target. Never changes what is allowed. A
 * step that is still stopping after its version was deleted leaves nothing.
 */
export async function recordTarget(input: RecordedTarget): Promise<void> {
  const { workflowId, versionId, pluginId, target, refusedRunId } = input
  const id = targetGrantId({ versionId, pluginId, targetId: target.id })
  const db = getDb()
  await db.transaction("rw", db.workflowTargetGrants, db.workflowVersions, async () => {
    if (!(await db.workflowVersions.get(versionId))) return
    // What the plugin calls it now replaces what it said before; the answer stays.
    const { action: _previous, ...known } = (await db.workflowTargetGrants.get(id)) ?? {}
    const askedAt = Date.now()
    await db.workflowTargetGrants.put({
      ...known,
      id,
      workflowId,
      versionId,
      pluginId,
      targetId: target.id,
      label: target.label,
      ...(target.action ? { action: target.action } : {}),
      askedAt,
      ...(refusedRunId ? { refusedAt: askedAt, refusedRunId } : {}),
    })
  })
}

/** A person's answer. Nothing else may call this. */
export async function setTargetGranted(id: string, granted: boolean): Promise<void> {
  await getDb()
    .workflowTargetGrants.where("id")
    .equals(id)
    .modify((row) => {
      delete row.refusedAt
      delete row.refusedRunId
      if (granted) row.allowedAt = Date.now()
      else delete row.allowedAt
    })
}

/** A target with the number of the version that asked for it. */
export interface VersionedTarget extends WorkflowTargetGrantRow {
  versionSequence: number
}

async function withVersions(rows: WorkflowTargetGrantRow[]): Promise<VersionedTarget[]> {
  const versions = await getDb().workflowVersions.bulkGet(rows.map((row) => row.versionId))
  return rows.map((row, i) => ({ ...row, versionSequence: versions[i]?.sequence ?? 0 }))
}

/**
 * What the versions of a workflow have asked for, most recent first.
 *
 * An older version can still run, because a published workflow that calls this
 * one keeps the version it was published with. Its answers stay in force until
 * a person takes them back, so they have to be found here too.
 */
export async function listWorkflowTargets(workflowId: string): Promise<VersionedTarget[]> {
  const rows = await getDb().workflowTargetGrants.where("workflowId").equals(workflowId).toArray()
  rows.sort((a, b) => b.askedAt - a.askedAt || a.id.localeCompare(b.id))
  return withVersions(rows)
}

/** A refused target, and whether its version is the one in production. */
export interface RefusedTarget extends VersionedTarget {
  workflowName: string
  inProduction: boolean
}

/** Targets for which a run was refused and nobody has answered yet, most recent first. */
export async function listRefusedTargets(): Promise<RefusedTarget[]> {
  const db = getDb()
  const rows = await withVersions(
    await db.workflowTargetGrants.orderBy("refusedAt").reverse().toArray()
  )
  const [workflows, deployments] = await Promise.all([
    db.workflows.bulkGet(rows.map((row) => row.workflowId)),
    Promise.all(rows.map((row) => getWorkflowDeployment(row.workflowId))),
  ])
  return rows.map((row, i) => ({
    ...row,
    workflowName: workflows[i]?.name ?? row.workflowId,
    inProduction: deployments[i]?.status === "active" && deployments[i].versionId === row.versionId,
  }))
}

/** Forget the targets of a deleted workflow or version. */
export async function forgetTargets(
  of: { workflowId: string } | { versionId: string }
): Promise<void> {
  const [index, value] = Object.entries(of)[0]!
  await getDb().workflowTargetGrants.where(index).equals(value).delete()
}
