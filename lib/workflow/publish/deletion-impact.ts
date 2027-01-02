import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { getDb, type CogniaDB } from "@/lib/db/schema"
import { getRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { isPlaceholderRuntimeTargetId } from "@/lib/runtime/runtime-target"
import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import { encryptedRuntimeTargetDatabaseName } from "@/lib/runtime/target-registry"
import { workflowDefinitionDigest } from "@/lib/workflow/remote/definition"
import { unfinishedWorkflowRunIds } from "@/lib/workflow/runtime/run-admission"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

/**
 * What deleting one workflow stops and removes. The person who decides is shown
 * one of these, and the delete compares it with what is there when it commits.
 */
export interface WorkflowDeletionScope {
  /**
   * Digests of the definition. More than one when a paired client's own changes
   * may or may not have reached its Host yet; none when there is no such row.
   */
  definitions: string[]
  /** Environments it is live in. */
  environments: string[]
  /** Its Apps that are online. Absent when the decider cannot see them. */
  appIds?: string[]
  /** Its runs that have not ended. Absent when the decider cannot see them. */
  runIds?: string[]
}

/** What stops when some workflows are deleted, as far as this device knows. */
export interface WorkflowDeletionImpact {
  /** Environments one of them is live in. */
  environments: string[]
  /** Titles of their Apps that are online. */
  apps: string[]
  /** Runs that have not ended, queued ones included. */
  runs: number
  /** The same, per workflow, to hold the delete to. */
  seen: Readonly<Record<string, WorkflowDeletionScope>>
}

/** Deleting the workflow would now take away something the decider did not see. */
export class WorkflowDeletionChangedError extends Error {
  constructor(
    readonly workflowId: string,
    readonly changed: "definition" | "scope"
  ) {
    super(
      changed === "definition"
        ? `Workflow ${workflowId} was changed after it was chosen for deletion`
        : `Workflow ${workflowId} is in use in more places than when it was chosen for deletion`
    )
    this.name = "WorkflowDeletionChangedError"
  }
}

/** The scope of a workflow nothing uses yet, such as one just created. */
export function unusedDeletionScope(workflow: VisualWorkflow): WorkflowDeletionScope {
  return {
    definitions: [workflowDefinitionDigest(workflow)],
    environments: [],
    appIds: [],
    runIds: [],
  }
}

export async function activeDeploymentsForDeletion(
  db: CogniaDB,
  workflowIds: readonly string[],
  definitions?: readonly (VisualWorkflow | undefined)[]
) {
  const accountId = getActiveAccountId()
  const { target, host } = getRuntimeSnapshot()
  const scope = getActiveRuntimeTargetContext()
  const paired =
    target?.kind === "companion" &&
    !isPlaceholderRuntimeTargetId(target.id) &&
    scope?.accountId === accountId &&
    scope.targetId === target.id &&
    db.name === encryptedRuntimeTargetDatabaseName(accountId, target.id)
  const rows = await db.workflowDeployments
    .where("workflowId")
    .anyOf(workflowIds)
    .filter((row) => row.status === "active")
    .toArray()

  if (!paired) return rows.filter((row) => row.accountId === accountId)
  const owner = host?.compatible && host.hostStateScope?.accountId
  if (owner) return rows.filter((row) => row.accountId === owner)
  if (!rows.length) return rows

  // On an offline start the Host manifest may not have arrived. Only an exact
  // publication pointer in this target's mirror identifies a different owner.
  const workflows = definitions ?? (await db.workflows.bulkGet([...workflowIds]))
  const byId = new Map(rows.map((row) => [row.id, row]))
  const owners = new Map<string, string>()
  for (const workflow of workflows) {
    const published = workflow?.published
    if (!workflow || !published?.deploymentId) continue
    const row = byId.get(published.deploymentId)
    if (
      row?.workflowId === workflow.id &&
      row.environment === "production" &&
      row.versionId === published.versionId &&
      row.revision === published.deploymentRevision
    ) {
      owners.set(workflow.id, row.accountId)
    }
  }
  return rows.filter((row) => row.accountId === (owners.get(row.workflowId) ?? accountId))
}

async function deletionSources(workflowIds: readonly string[]) {
  const db = getDb()
  const accountId = getActiveAccountId()
  // One after another: a definition may have to be decrypted, and a transaction
  // is held open for that only while nothing else is asked of it.
  const workflows = await db.workflows.bulkGet([...workflowIds])
  const apps = await db.workflowApps
    .where("workflowId")
    .anyOf(workflowIds)
    .filter((app) => app.accountId === accountId && Boolean(app.currentReleaseId))
    .toArray()
  const deployments = await activeDeploymentsForDeletion(db, workflowIds, workflows)
  const runs = await Promise.all(workflowIds.map(unfinishedWorkflowRunIds))
  return { workflows, deployments, apps, runs }
}

type DeletionSources = Awaited<ReturnType<typeof deletionSources>>

function scopeOf(
  workflowId: string,
  index: number,
  { workflows, deployments, apps, runs }: DeletionSources
): WorkflowDeletionScope {
  const workflow = workflows[index]
  return {
    definitions: workflow ? [workflowDefinitionDigest(workflow)] : [],
    environments: deployments
      .filter((row) => row.workflowId === workflowId)
      .map(({ environment }) => environment)
      .sort(),
    appIds: apps.filter((app) => app.workflowId === workflowId).map(({ id }) => id),
    runIds: runs[index],
  }
}

export async function describeWorkflowDeletion(
  workflowIds: readonly string[],
  locale: string
): Promise<WorkflowDeletionImpact> {
  const db = getDb()
  const sources = await db.transaction(
    "r",
    [db.workflows, db.workflowDeployments, db.workflowApps, db.workflowRuns],
    () => deletionSources(workflowIds)
  )
  const { deployments, apps, runs } = sources
  return {
    environments: [...new Set(deployments.map(({ environment }) => environment))].sort(),
    apps: apps.map(({ draft: { localized }, slug }) => {
      const content = locale === "zh-CN" ? localized["zh-CN"] : localized.en
      return content?.title || slug
    }),
    runs: runs.reduce((sum, ids) => sum + ids.length, 0),
    seen: Object.fromEntries(workflowIds.map((id, index) => [id, scopeOf(id, index, sources)])),
  }
}

/**
 * Refuse a delete that would take away more than `seen` names. What has gone
 * since (a run that ended, an App taken offline) is fine. Call it in the
 * transaction that deletes, which has to cover the four tables it reads.
 */
export async function assertDeletionSeen(
  workflowId: string,
  seen: WorkflowDeletionScope
): Promise<void> {
  const now = scopeOf(workflowId, 0, await deletionSources([workflowId]))
  if (now.definitions.some((digest) => !seen.definitions.includes(digest))) {
    throw new WorkflowDeletionChangedError(workflowId, "definition")
  }
  const unseen = (current: string[] | undefined, known: string[] | undefined) =>
    known !== undefined && current !== undefined && current.some((id) => !known.includes(id))
  if (
    unseen(now.environments, seen.environments) ||
    unseen(now.appIds, seen.appIds) ||
    unseen(now.runIds, seen.runIds)
  ) {
    throw new WorkflowDeletionChangedError(workflowId, "scope")
  }
}
