import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { getDb } from "@/lib/db/schema"
import { getWorkflow } from "@/lib/db/workflows"
import { deleteUnusedHttpCredentials } from "@/lib/workflow/credentials/unused-credentials"
import { workflowContentOf } from "@/lib/workflow/definition/content"
import { updateWorkflowWithPublication } from "@/lib/workflow/publish/publication-lifecycle"
import { loggers } from "@cognia/logging"
import type {
  WorkflowDependencyLock,
  WorkflowVersion,
} from "@cognia/plugin-contract/types/workflow/deployment"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

export interface WorkflowVersionReferences {
  deployments: number
  appReleases: number
  invocations: number
  runs: number
  conversations: number
  dependencyLocks: number
}

export interface WorkflowVersionDetails {
  version: WorkflowVersion
  references: WorkflowVersionReferences
  currentEnvironments: string[]
  deletable: boolean
  deleteBlockers: string[]
}

export interface WorkflowVersionExport {
  format: "cognia-workflow-version"
  formatVersion: 1
  exportedAt: number
  workflowVersion: WorkflowVersion
}

export class WorkflowVersionInUseError extends Error {
  constructor(readonly blockers: string[]) {
    super(`Workflow version is in use: ${blockers.join(", ")}`)
    this.name = "WorkflowVersionInUseError"
  }
}

function cloneSerializable<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function dependencyLockContainsVersion(
  lock: WorkflowDependencyLock | undefined,
  versionId: string
): boolean {
  if (!lock) return false
  return Object.values(lock.workflows).some(
    (binding) =>
      binding.versionId === versionId ||
      dependencyLockContainsVersion(binding.dependencyLock, versionId)
  )
}

async function ownedVersion(
  workflowId: string,
  versionId: string,
  localAccountId = getActiveAccountId()
): Promise<WorkflowVersion> {
  const version = await getDb().workflowVersions.get(versionId)
  if (!version || version.workflowId !== workflowId || version.accountId !== localAccountId) {
    throw new Error(`Workflow version ${versionId} does not belong to workflow ${workflowId}`)
  }
  return version
}

export async function getWorkflowVersionDetails(
  workflowId: string,
  versionId: string,
  localAccountId = getActiveAccountId()
): Promise<WorkflowVersionDetails> {
  const db = getDb()
  const version = await ownedVersion(workflowId, versionId, localAccountId)
  let directRuns = 0
  let invocationDepLocks = 0
  let runDepLocks = 0
  const [versions, deployments, appReleases, directInvocations, conversations] = await Promise.all([
    db.workflowVersions.where("workflowId").equals(workflowId).toArray(),
    db.workflowDeployments.where("workflowId").equals(workflowId).toArray(),
    // Scan all account app releases so a parent Workflow App release locking
    // this sub-workflow version (directly or transitively) blocks deletion (ADV-04).
    db.workflowAppReleases.where("accountId").equals(localAccountId).toArray(),
    db.workflowInvocations.where("versionId").equals(versionId).count(),
    db.workflowConversations.where("accountId").equals(localAccountId).toArray(),
    db.workflowInvocations.each((row) => {
      if (dependencyLockContainsVersion(row.dependencyLock, versionId)) {
        invocationDepLocks += 1
      }
    }),
    db.workflowRuns.each((row) => {
      if (row.versionId === versionId) directRuns += 1
      if (dependencyLockContainsVersion(row.dependencyLock, versionId)) {
        runDepLocks += 1
      }
    }),
  ])
  const dependencyLocks =
    invocationDepLocks +
    runDepLocks +
    appReleases.filter((row) => dependencyLockContainsVersion(row.dependencyLock, versionId)).length
  const references: WorkflowVersionReferences = {
    deployments: deployments.filter((row) => row.versionId === versionId).length,
    appReleases: appReleases.filter(
      (row) => row.workflowId === workflowId && row.versionId === versionId
    ).length,
    invocations: directInvocations,
    runs: directRuns,
    conversations: conversations.filter((row) => row.versionId === versionId).length,
    dependencyLocks,
  }
  const currentEnvironments = deployments
    .filter((row) => row.versionId === versionId)
    .map((row) => row.environment)
  const deleteBlockers = [
    ...(references.deployments ? ["deployment pointer"] : []),
    ...(references.appReleases ? ["app release"] : []),
    ...(references.invocations ? ["invocation"] : []),
    ...(references.runs ? ["run history"] : []),
    ...(references.conversations ? ["conversation"] : []),
    ...(references.dependencyLocks ? ["dependency lock"] : []),
    ...(versions.length <= 1 ? ["last version"] : []),
  ]
  return {
    version,
    references,
    currentEnvironments,
    deletable: deleteBlockers.length === 0,
    deleteBlockers,
  }
}

/**
 * Make the draft what a version was. What the draft has and the version had not
 * goes too. The row keeps its identity, its place in the library, its test pins
 * (a version holds none) and the promotion gate, which guards production rather
 * than describe the workflow. The production pointer is preserved.
 *
 * `expectedUpdatedAt` is the draft revision the caller agreed to replace; a
 * draft saved elsewhere since is refused with `WorkflowSaveConflictError`.
 */
export async function restoreWorkflowVersionToDraft(
  workflowId: string,
  versionId: string,
  at = Date.now(),
  { expectedUpdatedAt }: { expectedUpdatedAt?: number } = {}
): Promise<VisualWorkflow> {
  const [version, current] = await Promise.all([
    ownedVersion(workflowId, versionId),
    getWorkflow(workflowId),
  ])
  if (!current) throw new Error(`Workflow ${workflowId} not found`)
  const content = workflowContentOf(cloneSerializable(version.definition))
  const result = await updateWorkflowWithPublication(
    workflowId,
    {
      ...content,
      pinData: current.pinData,
      settings: { ...content.settings, promotionGate: current.settings.promotionGate },
    },
    at,
    { expectedUpdatedAt: expectedUpdatedAt ?? current.updatedAt, monotonic: true }
  )
  if (!result) throw new Error(`Workflow ${workflowId} not found`)
  return result.workflow
}

/** An archive of one version. The workflow importers read the definition in it. */
export async function exportWorkflowVersion(
  workflowId: string,
  versionId: string,
  exportedAt = Date.now()
): Promise<WorkflowVersionExport> {
  const version = await ownedVersion(workflowId, versionId)
  return {
    format: "cognia-workflow-version",
    formatVersion: 1,
    exportedAt,
    workflowVersion: cloneSerializable(version),
  }
}

/**
 * Delete a version nothing refers to, with the keys only it still named. A key
 * the secret store does not let go of does not bring the version back.
 */
export async function deleteWorkflowVersion(workflowId: string, versionId: string): Promise<void> {
  const db = getDb()
  const { definition } = await db.transaction(
    "rw",
    [
      db.workflowVersions,
      db.workflowDeployments,
      db.workflowAppReleases,
      db.workflowInvocations,
      db.workflowRuns,
      db.workflowConversations,
    ],
    async () => {
      // Single atomic check + delete inside the rw transaction avoids running
      // the version reference scan twice (previously once outside and once inside).
      const latest = await getWorkflowVersionDetails(workflowId, versionId)
      if (!latest.deletable) throw new WorkflowVersionInUseError(latest.deleteBlockers)
      await db.workflowVersions.delete(versionId)
      return latest.version
    }
  )
  try {
    await deleteUnusedHttpCredentials([definition])
  } catch (error) {
    loggers.store.warn("workflow version delete: a key of a step could not be removed", {
      error: String(error),
    })
  }
}
