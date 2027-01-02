import Dexie from "dexie"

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

/** A version without the graph it holds, as a list shows it. */
export type WorkflowVersionSummary = Pick<
  WorkflowVersion,
  "id" | "sequence" | "versionName" | "releaseNotes" | "createdBy" | "createdAt"
>

const versionsBySequence = (workflowId: string, db: CogniaDB) =>
  db.workflowVersions
    .where("[workflowId+sequence]")
    .between([workflowId, Dexie.minKey], [workflowId, Dexie.maxKey])

/**
 * The number of a workflow's next version. Read from the index, so it costs the
 * same whatever the history holds. Call it in the transaction that adds the
 * version, or two publications could take one number.
 */
export async function nextVersionSequence(workflowId: string, db = getDb()): Promise<number> {
  const last = (await versionsBySequence(workflowId, db).lastKey()) as unknown as
    [string, number] | undefined
  return (last?.[1] ?? 0) + 1
}

/**
 * The newest versions of a workflow, and how many there are in all. Each row
 * holds a whole graph, so only what fills the page is read, unless `text` has
 * to be looked for.
 */
export async function listWorkflowVersionPage(
  workflowId: string,
  { limit, text = "" }: { limit: number; text?: string }
): Promise<{ versions: WorkflowVersionSummary[]; more: boolean; total: number }> {
  const db = getDb()
  const wanted = text.trim().toLocaleLowerCase()
  const newest = versionsBySequence(workflowId, db).reverse()
  const matching = wanted
    ? newest.filter((version) =>
        [
          version.id,
          String(version.sequence),
          version.versionName,
          version.releaseNotes,
          version.createdBy,
        ].some((value) => value?.toLocaleLowerCase().includes(wanted))
      )
    : newest
  const [rows, total] = await Promise.all([
    matching.limit(limit + 1).toArray(),
    versionsBySequence(workflowId, db).count(),
  ])
  return {
    versions: rows
      .slice(0, limit)
      .map(({ id, sequence, versionName, releaseNotes, createdBy, createdAt }) => ({
        id,
        sequence,
        versionName,
        releaseNotes,
        createdBy,
        createdAt,
      })),
    more: rows.length > limit,
    total,
  }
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
      environment: deployment.environment,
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
