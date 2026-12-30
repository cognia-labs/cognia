import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import type {
  WorkflowDeployment,
  WorkflowDependencyBinding,
  WorkflowEntrypoint,
  WorkflowExecutionBinding,
  WorkflowVersion,
} from "@cognia/plugin-contract/types/workflow/deployment"
import type {
  VisualWorkflow,
  WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import { type CogniaDB, getDb } from "./schema"

export async function listWorkflowVersions(workflowId: string): Promise<WorkflowVersion[]> {
  return getDb().workflowVersions.where("workflowId").equals(workflowId).sortBy("sequence")
}

export async function getWorkflowVersion(
  versionId: string,
  db = getDb()
): Promise<WorkflowVersion | undefined> {
  return db.workflowVersions.get(versionId)
}

export async function getWorkflowDeployment(
  workflowId: string,
  environment = "production",
  accountId = getActiveAccountId(),
  db = getDb()
): Promise<WorkflowDeployment | undefined> {
  return db.workflowDeployments
    .where("[accountId+workflowId+environment]")
    .equals([accountId, workflowId, environment])
    .first()
}

export async function getWorkflowDeploymentById(
  deploymentId: string,
  accountId = getActiveAccountId(),
  db = getDb()
): Promise<WorkflowDeployment | undefined> {
  const deployment = await db.workflowDeployments.get(deploymentId)
  return deployment?.accountId === accountId ? deployment : undefined
}

export interface ResolvedWorkflowDeployment {
  deployment: WorkflowDeployment
  version: WorkflowVersion
  workflow: VisualWorkflow
  binding: WorkflowExecutionBinding
}

type DeploymentProvenance = {
  entrypoint?: WorkflowEntrypoint
  caller?: string
  idempotencyKey?: string
}

export class InvalidWorkflowVersionError extends Error {
  constructor(deploymentId: string) {
    super(`Workflow deployment ${deploymentId} points to an invalid version`)
  }
}

export function hasWorkflowTriggerBinding(
  workflow: VisualWorkflow,
  triggerId: string,
  triggerKind: WorkflowNodeKind
): boolean {
  const trigger = workflow.nodes.find((node) => node.id === triggerId)
  return trigger?.type === triggerKind && trigger.data.disabled !== true
}

async function hydrateWorkflowDeployment(
  db: CogniaDB,
  deployment: WorkflowDeployment | undefined,
  versionId: string | undefined,
  provenance: DeploymentProvenance,
  defaults: { entrypoint: WorkflowEntrypoint; caller: string }
): Promise<ResolvedWorkflowDeployment | undefined> {
  if (!deployment || !versionId) return undefined
  const version = await getWorkflowVersion(versionId, db)
  if (
    !version ||
    version.workflowId !== deployment.workflowId ||
    version.accountId !== deployment.accountId
  ) {
    throw new InvalidWorkflowVersionError(deployment.id)
  }
  return {
    deployment: { ...deployment, versionId, revision: deployment.revision },
    version,
    workflow: version.definition,
    binding: {
      versionId: version.id,
      deploymentId: deployment.id,
      deploymentRevision: deployment.revision,
      entrypoint: provenance.entrypoint ?? defaults.entrypoint,
      caller: provenance.caller ?? defaults.caller,
      ...(provenance.idempotencyKey ? { idempotencyKey: provenance.idempotencyKey } : {}),
    },
  }
}

/** Resolve an active pointer and hydrate exactly the immutable graph it selects. */
export async function resolveWorkflowDeployment(
  workflowId: string,
  environment = "production",
  provenance: DeploymentProvenance = {},
  accountId = getActiveAccountId(),
  db = getDb()
): Promise<ResolvedWorkflowDeployment | undefined> {
  const deployment = await getWorkflowDeployment(workflowId, environment, accountId, db)
  if (!deployment || deployment.status !== "active") return undefined
  return hydrateWorkflowDeployment(db, deployment, deployment.versionId, provenance, {
    entrypoint: "trigger",
    caller: "internal",
  })
}

export async function resolveWorkflowDeploymentById(
  deploymentId: string,
  provenance: DeploymentProvenance = {}
): Promise<ResolvedWorkflowDeployment | undefined> {
  const db = getDb()
  const deployment = await getWorkflowDeploymentById(deploymentId, getActiveAccountId(), db)
  if (!deployment || deployment.status !== "active") return undefined
  return hydrateWorkflowDeployment(db, deployment, deployment.versionId, provenance, {
    entrypoint: "http",
    caller: "anonymous",
  })
}

/** Hydrate the exact version selected by an already-admitted parent run. */
export async function resolveLockedWorkflowDeployment(
  locked: WorkflowDependencyBinding,
  provenance: DeploymentProvenance = {}
): Promise<ResolvedWorkflowDeployment | undefined> {
  const db = getDb()
  const deployment = await getWorkflowDeploymentById(locked.deploymentId, getActiveAccountId(), db)
  if (!deployment || deployment.workflowId !== locked.workflowId) return undefined
  const resolved = await hydrateWorkflowDeployment(
    db,
    { ...deployment, revision: locked.deploymentRevision },
    locked.versionId,
    provenance,
    { entrypoint: "subworkflow", caller: "internal" }
  )
  if (resolved && locked.dependencyLock) {
    resolved.binding.dependencyLock = locked.dependencyLock
  }
  return resolved
}
