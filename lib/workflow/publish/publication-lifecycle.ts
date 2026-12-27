/**
 * Workflow publication, staging promotion, and unpublish lifecycle operations.
 *
 * Derives callable input/output schemas, creates version snapshots and deployments,
 * runs promotion preflight checks, and synchronizes backing skill-catalog entries.
 */

import { WorkflowSaveConflictError } from "./save-conflict-error"
export { WorkflowSaveConflictError } from "./save-conflict-error"
import type { Skill } from "@cognia/agent-config-types"

import { getDb, withDbReopenRetry } from "@/lib/db/schema"
import { upsertSkillByCanonicalId, workflowSkillBody } from "@/lib/db/skills"
import { recordTombstones } from "@/lib/db/tombstones"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { derivePublishedInterface } from "@/lib/workflow/definition/published-interface"
import { assertWorkflowWritable } from "@/lib/workflow/definition/read-only"
import { assertWorkflowPublishable } from "@/lib/workflow/publish/publish-validation"
import {
  evaluateWorkflowPromotionPreflight,
  WorkflowPromotionBlockedError,
  type EvaluatePromotionPreflightInput,
  type WorkflowPromotionPreflightReport,
} from "@/lib/workflow/publish/promotion-preflight"
import {
  createWorkflowVersion,
  workflowDeploymentId,
} from "@/lib/workflow/versioning/version-snapshot"
import type {
  VisualWorkflow,
  WorkflowInterface,
} from "@cognia/plugin-contract/types/workflow/visual"

/** Canonical id of the skill-catalog entry backing a published workflow. */
export function workflowSkillCanonicalId(workflowId: string): string {
  return `workflow:${workflowId}`
}

function workflowIdFromSkillCanonicalId(canonicalId?: string): string | undefined {
  if (!canonicalId?.startsWith("workflow:")) return undefined
  const workflowId = canonicalId.slice("workflow:".length)
  return workflowId || undefined
}

/**
 * Slug-based publication identifier shown in the UI. Workflow execution still
 * goes through the single shared `wf_run_workflow_typed` runner.
 */
export function toolNameForWorkflow(workflow: Pick<VisualWorkflow, "name">): string {
  const slug = workflow.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40)
  return `wf_${slug || "workflow"}`
}

function workflowSkillDescription(workflow: Pick<VisualWorkflow, "name" | "description">): string {
  return workflow.description?.trim() || `Run the "${workflow.name}" workflow.`
}

function expectedWorkflowSkill(workflow: VisualWorkflow) {
  return {
    name: workflow.name,
    description: workflowSkillDescription(workflow),
    content: workflowSkillBody(workflow.name),
    category: "meta" as const,
    source: "generated" as const,
    canonicalId: workflowSkillCanonicalId(workflow.id),
    kind: "workflow" as const,
    workflowId: workflow.id,
  }
}

function workflowSkillNeedsSync(existing: Skill | undefined, workflow: VisualWorkflow): boolean {
  if (!existing) return true
  const expected = expectedWorkflowSkill(workflow)
  return (
    existing.name !== expected.name ||
    existing.description !== expected.description ||
    existing.content !== expected.content ||
    existing.category !== expected.category ||
    existing.source !== expected.source ||
    existing.canonicalId !== expected.canonicalId ||
    existing.kind !== expected.kind ||
    existing.workflowId !== expected.workflowId
  )
}

async function syncWorkflowSkill(
  workflow: VisualWorkflow,
  existing?: Skill
): Promise<{ skill: Skill; created: boolean }> {
  const canonicalId = workflowSkillCanonicalId(workflow.id)
  return upsertSkillByCanonicalId({
    canonicalId,
    draft: expectedWorkflowSkill(workflow),
    existingByCanonicalId: new Map(existing ? [[canonicalId, existing]] : []),
  })
}

async function findWorkflowSkill(workflowId: string): Promise<Skill | undefined> {
  const canonicalId = workflowSkillCanonicalId(workflowId)
  return (await getDb().skills.toArray()).find((skill) => skill.canonicalId === canonicalId)
}

/**
 * The draft row's `updatedAt` before and after a publication change. The change
 * is written on the draft, so an editor that holds `from` holds `to` now, and
 * one that holds anything else has missed somebody else's save.
 */
export interface DraftRevisionStep {
  from: number
  to: number
}

export interface PublishWorkflowResult {
  toolName: string
  workflowInterface: WorkflowInterface
  skillId: string
  created: boolean
  versionId: string
  deploymentId: string
  deploymentRevision: number
  draft: DraftRevisionStep
}

export interface PublishOptions {
  versionName?: string
  releaseNotes?: string
  createdBy?: string
  /**
   * The draft revision the caller means to publish. A draft saved elsewhere
   * since is refused with {@link WorkflowSaveConflictError}.
   */
  expectedUpdatedAt?: number
}

/** The saved draft a version is minted from, once it may be. */
function assertPublishableDraft(
  workflow: VisualWorkflow,
  expectedUpdatedAt: number | undefined
): void {
  // A derived workflow is not its own definition: publishing it would mint a
  // second skill for the playbook skill it came from.
  assertWorkflowWritable(workflow)
  if (expectedUpdatedAt !== undefined && workflow.updatedAt !== expectedUpdatedAt) {
    throw new WorkflowSaveConflictError(
      workflow.id,
      expectedUpdatedAt,
      workflow.updatedAt,
      workflow
    )
  }
  assertWorkflowPublishable(workflow)
}

const nextRevision = (workflow: VisualWorkflow): DraftRevisionStep => ({
  from: workflow.updatedAt,
  to: Math.max(Date.now(), workflow.updatedAt + 1),
})

/** Explicitly publish or re-publish a workflow and its generated Skill. */
export async function publishWorkflowLifecycle(
  workflowId: string,
  at: number,
  { expectedUpdatedAt, ...metadata }: PublishOptions = {}
): Promise<PublishWorkflowResult> {
  const localAccountId = getActiveAccountId()
  return withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction(
      "rw",
      db.workflows,
      db.skills,
      db.skillResources,
      db.workflowVersions,
      db.workflowDeployments,
      async () => {
        const [existing, versions, existingDeployment, existingSkill] = await Promise.all([
          db.workflows.get(workflowId),
          db.workflowVersions.where("workflowId").equals(workflowId).sortBy("sequence"),
          db.workflowDeployments
            .where("[accountId+workflowId+environment]")
            .equals([localAccountId, workflowId, "production"])
            .first(),
          findWorkflowSkill(workflowId),
        ])
        if (!existing) throw new Error(`publishWorkflow: workflow ${workflowId} not found`)
        assertPublishableDraft(existing, expectedUpdatedAt)

        const workflowInterface = derivePublishedInterface(existing)
        const toolName = toolNameForWorkflow(existing)
        const version = createWorkflowVersion({
          workflow: existing,
          workflowInterface,
          accountId: localAccountId,
          sequence: (versions.at(-1)?.sequence ?? 0) + 1,
          createdAt: at,
          ...metadata,
        })
        const deploymentId =
          existingDeployment?.id ?? workflowDeploymentId(localAccountId, workflowId, "production")
        const deploymentRevision = (existingDeployment?.revision ?? 0) + 1
        const draft = nextRevision(existing)
        const workflow: VisualWorkflow = {
          ...existing,
          interface: workflowInterface,
          published: {
            at,
            toolName,
            versionId: version.id,
            deploymentId,
            deploymentRevision,
          },
          updatedAt: draft.to,
        }
        await Promise.all([
          db.workflowVersions.add(version),
          db.workflowDeployments.put({
            id: deploymentId,
            accountId: localAccountId,
            workflowId,
            environment: "production",
            versionId: version.id,
            revision: deploymentRevision,
            status: "active",
            createdAt: existingDeployment?.createdAt ?? at,
            updatedAt: at,
          }),
          db.workflows.put(workflow),
        ])
        const { skill, created } = await syncWorkflowSkill(workflow, existingSkill)
        return {
          toolName,
          workflowInterface,
          skillId: skill.id,
          created,
          versionId: version.id,
          deploymentId,
          deploymentRevision,
          draft,
        }
      }
    )
  })
}

/**
 * Delete a generated workflow Skill inside the caller's transaction, which
 * must include `syncTombstones`. Paired clients mirror `skills` and learn about
 * a delete only from the tombstone, so an unpublished workflow's Skill would
 * otherwise stay callable-looking on every paired phone.
 */
async function deleteGeneratedSkill(skillId: string): Promise<void> {
  await recordTombstones("skills", [skillId])
  await getDb().skills.delete(skillId)
}

/**
 * Explicitly remove a workflow's callable contract and generated Skill.
 * `undefined` when the workflow has no draft row to write that on.
 */
export async function unpublishWorkflowLifecycle(
  workflowId: string
): Promise<DraftRevisionStep | undefined> {
  const localAccountId = getActiveAccountId()
  const db = getDb()
  return db.transaction(
    "rw",
    db.workflows,
    db.skills,
    db.workflowDeployments,
    db.syncTombstones,
    async () => {
      const [stored, deployment] = await Promise.all([
        db.workflows.get(workflowId),
        db.workflowDeployments
          .where("[accountId+workflowId+environment]")
          .equals([localAccountId, workflowId, "production"])
          .first(),
      ])
      const draft = stored && nextRevision(stored)
      if (draft) {
        await db.workflows.put({
          ...stored,
          interface: undefined,
          published: undefined,
          // The schedule ends here. Publishing again starts a new one, which
          // owes nothing for the time nobody asked it to run.
          triggerCronState: undefined,
          updatedAt: draft.to,
        })
      }
      if (deployment) {
        await db.workflowDeployments.put({
          ...deployment,
          status: "disabled",
          revision: deployment.revision + 1,
          updatedAt: Date.now(),
        })
      }
      const skill = await findWorkflowSkill(workflowId)
      if (skill) await deleteGeneratedSkill(skill.id)
      return draft
    }
  )
}

export interface PublishWorkflowToStagingResult {
  versionId: string
  sequence: number
  deploymentId: string
  deploymentRevision: number
  workflowInterface: WorkflowInterface
}

export interface PromoteStagingToProductionOptions {
  /** Override preflight checks (e.g., admin bypass with explicit audit reason). */
  skipPreflight?: boolean
  listExecutionHosts?: EvaluatePromotionPreflightInput["listExecutionHosts"]
}

export interface PromoteStagingToProductionResult extends PublishWorkflowResult {
  preflight: WorkflowPromotionPreflightReport
}

/**
 * Publish the saved workflow draft into the `staging` deployment pointer
 * without altering production (`workflows.published`, Skill, or prod triggers).
 */
export async function publishWorkflowToStagingLifecycle(
  workflowId: string,
  at: number,
  { expectedUpdatedAt, ...metadata }: PublishOptions = {}
): Promise<PublishWorkflowToStagingResult> {
  const localAccountId = getActiveAccountId()
  return withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction(
      "rw",
      db.workflows,
      db.workflowVersions,
      db.workflowDeployments,
      async () => {
        const [existing, versions, existingStaging] = await Promise.all([
          db.workflows.get(workflowId),
          db.workflowVersions.where("workflowId").equals(workflowId).sortBy("sequence"),
          db.workflowDeployments
            .where("[accountId+workflowId+environment]")
            .equals([localAccountId, workflowId, "staging"])
            .first(),
        ])
        if (!existing) throw new Error(`publishWorkflowToStaging: workflow ${workflowId} not found`)
        assertPublishableDraft(existing, expectedUpdatedAt)

        const workflowInterface = derivePublishedInterface(existing)
        const sequence = (versions.at(-1)?.sequence ?? 0) + 1
        const version = createWorkflowVersion({
          workflow: existing,
          workflowInterface,
          accountId: localAccountId,
          sequence,
          createdAt: at,
          ...metadata,
        })
        const deploymentId =
          existingStaging?.id ?? workflowDeploymentId(localAccountId, workflowId, "staging")
        const deploymentRevision = (existingStaging?.revision ?? 0) + 1
        await Promise.all([
          db.workflowVersions.add(version),
          db.workflowDeployments.put({
            id: deploymentId,
            accountId: localAccountId,
            workflowId,
            environment: "staging",
            versionId: version.id,
            revision: deploymentRevision,
            status: "active",
            createdAt: existingStaging?.createdAt ?? at,
            updatedAt: at,
          }),
        ])
        return {
          versionId: version.id,
          sequence,
          deploymentId,
          deploymentRevision,
          workflowInterface,
        }
      }
    )
  })
}

/**
 * Run pre-promotion verification (graph, Eval, Host readiness, credentials) on
 * the active `staging` version and atomically promote that immutable version
 * into `production`.
 */
export async function promoteWorkflowStagingToProductionLifecycle(
  workflowId: string,
  at: number,
  options: PromoteStagingToProductionOptions = {}
): Promise<PromoteStagingToProductionResult> {
  const localAccountId = getActiveAccountId()
  const db = getDb()
  const [storedDraft, stagingDeployment] = await Promise.all([
    db.workflows.get(workflowId),
    db.workflowDeployments
      .where("[accountId+workflowId+environment]")
      .equals([localAccountId, workflowId, "staging"])
      .first(),
  ])
  if (!storedDraft) throw new Error(`promoteWorkflow: workflow ${workflowId} not found`)
  assertWorkflowWritable(storedDraft)
  if (!stagingDeployment || stagingDeployment.status !== "active") {
    throw new Error(`promoteWorkflow: workflow ${workflowId} has no active staging deployment`)
  }
  const version = await db.workflowVersions.get(stagingDeployment.versionId)
  if (!version || version.workflowId !== workflowId || version.accountId !== localAccountId) {
    throw new Error(
      `promoteWorkflow: staging version ${stagingDeployment.versionId} is not owned by workflow ${workflowId}`
    )
  }

  const preflight = await evaluateWorkflowPromotionPreflight({
    workflow: version.definition,
    versionId: version.id,
    targetEnvironment: "production",
    policy: storedDraft.settings.promotionGate ?? version.definition.settings.promotionGate,
    now: at,
    listExecutionHosts: options.listExecutionHosts,
  })
  if (!options.skipPreflight && !preflight.ok) {
    throw new WorkflowPromotionBlockedError(preflight)
  }

  const promoted = await withDbReopenRetry(() =>
    db.transaction(
      "rw",
      db.workflows,
      db.skills,
      db.skillResources,
      db.workflowVersions,
      db.workflowDeployments,
      async () => {
        const [currentDraft, prodDeployment, existingSkill] = await Promise.all([
          db.workflows.get(workflowId),
          db.workflowDeployments
            .where("[accountId+workflowId+environment]")
            .equals([localAccountId, workflowId, "production"])
            .first(),
          findWorkflowSkill(workflowId),
        ])
        if (!currentDraft) throw new Error(`promoteWorkflow: workflow ${workflowId} not found`)
        assertWorkflowWritable(currentDraft)

        const deploymentId =
          prodDeployment?.id ?? workflowDeploymentId(localAccountId, workflowId, "production")
        const deploymentRevision = (prodDeployment?.revision ?? 0) + 1
        const toolName = toolNameForWorkflow(version.definition)
        const published = {
          at,
          toolName,
          versionId: version.id,
          deploymentId,
          deploymentRevision,
        }
        const projection: VisualWorkflow = {
          ...version.definition,
          interface: version.interface,
          published,
        }
        const draft = nextRevision(currentDraft)
        const nextDraft: VisualWorkflow = {
          ...currentDraft,
          interface: version.interface,
          published,
          updatedAt: draft.to,
        }
        await Promise.all([
          db.workflowDeployments.put({
            id: deploymentId,
            accountId: localAccountId,
            workflowId,
            environment: "production",
            versionId: version.id,
            revision: deploymentRevision,
            status: "active",
            createdAt: prodDeployment?.createdAt ?? at,
            updatedAt: at,
          }),
          db.workflows.put(nextDraft),
        ])
        const synced = await syncWorkflowSkill(projection, existingSkill)
        return {
          toolName,
          workflowInterface: version.interface,
          skillId: synced.skill.id,
          created: synced.created,
          versionId: version.id,
          deploymentId,
          deploymentRevision,
          draft,
        }
      }
    )
  )

  return { ...promoted, preflight }
}

/** Atomically point production back to an existing immutable version. */
export async function rollbackWorkflowLifecycle(
  workflowId: string,
  versionId: string,
  at: number
): Promise<PublishWorkflowResult> {
  const localAccountId = getActiveAccountId()
  const db = getDb()
  return db.transaction(
    "rw",
    db.workflows,
    db.skills,
    db.skillResources,
    db.workflowVersions,
    db.workflowDeployments,
    async () => {
      const [stored, version, deployment, skill] = await Promise.all([
        db.workflows.get(workflowId),
        db.workflowVersions.get(versionId),
        db.workflowDeployments
          .where("[accountId+workflowId+environment]")
          .equals([localAccountId, workflowId, "production"])
          .first(),
        findWorkflowSkill(workflowId),
      ])
      if (!stored) throw new Error(`rollbackWorkflow: workflow ${workflowId} not found`)
      if (!version || version.workflowId !== workflowId || version.accountId !== localAccountId) {
        throw new Error(
          `rollbackWorkflow: version ${versionId} is not owned by workflow ${workflowId}`
        )
      }
      if (!deployment) {
        throw new Error(`rollbackWorkflow: production deployment for ${workflowId} not found`)
      }
      // Rolling back makes the version active again: it passes the same gate a
      // fresh publish does, so a version minted before a rule existed cannot
      // slip back into production around it.
      assertWorkflowPublishable(version.definition)

      const deploymentRevision = deployment.revision + 1
      const toolName = toolNameForWorkflow(version.definition)
      const published = {
        at,
        toolName,
        versionId: version.id,
        deploymentId: deployment.id,
        deploymentRevision,
      }
      const projection: VisualWorkflow = {
        ...version.definition,
        interface: version.interface,
        published,
      }
      const draft = nextRevision(stored)

      await Promise.all([
        db.workflowDeployments.put({
          ...deployment,
          versionId: version.id,
          revision: deploymentRevision,
          status: "active",
          updatedAt: at,
        }),
        db.workflows.put({
          ...stored,
          interface: version.interface,
          published,
          updatedAt: draft.to,
        }),
      ])
      const synced = await syncWorkflowSkill(projection, skill)
      return {
        toolName,
        workflowInterface: version.interface,
        skillId: synced.skill.id,
        created: synced.created,
        versionId: version.id,
        deploymentId: deployment.id,
        deploymentRevision,
        draft,
      }
    }
  )
}

export interface WorkflowMutationResult {
  workflow: VisualWorkflow
  publicationInvalidated: boolean
}

export interface WorkflowMutationOptions {
  /**
   * Optimistic concurrency guard (ADV-06): when provided, refuse to write if
   * the stored row's `updatedAt` no longer matches this revision.
   */
  expectedUpdatedAt?: number
  /** Guarantee the committed `updatedAt` strictly advances past `existing.updatedAt`. */
  monotonic?: boolean
}

/**
 * Apply an ordinary workflow edit while keeping an existing publication and
 * its generated Skill consistent in the same Dexie transaction.
 */
export async function updateWorkflowWithPublication(
  id: string,
  patch: Partial<VisualWorkflow>,
  updatedAt: number,
  options?: WorkflowMutationOptions
): Promise<WorkflowMutationResult | undefined> {
  const db = getDb()
  return db.transaction("rw", db.workflows, db.skills, async () => {
    const existing = await db.workflows.get(id)
    if (!existing) return undefined

    assertWorkflowWritable(existing)
    if (
      options?.expectedUpdatedAt !== undefined &&
      existing.updatedAt !== options.expectedUpdatedAt
    ) {
      throw new WorkflowSaveConflictError(
        id,
        options.expectedUpdatedAt,
        existing.updatedAt,
        existing
      )
    }
    const {
      id: _ignoredId,
      createdAt: _ignoredCreatedAt,
      updatedAt: _ignoredUpdatedAt,
      schemaVersion: _ignoredSchemaVersion,
      interface: _ignoredInterface,
      published: _ignoredPublished,
      // Pause overrides and cron runtime watermarks are set only through their
      // runtime controllers; an editor snapshot loaded earlier must not erase
      // them on save.
      triggerPauses: _ignoredTriggerPauses,
      triggerCronState: _ignoredTriggerCronState,
      // Only the compiler that owns a derived row sets these; an ordinary
      // edit can neither mark a row derived nor lift its read-only flag.
      derivedFrom: _ignoredDerivedFrom,
      readOnly: _ignoredReadOnly,
      ...ordinaryPatch
    } = patch
    const nextUpdatedAt = options?.monotonic
      ? Math.max(updatedAt, existing.updatedAt + 1)
      : updatedAt
    const workflow: VisualWorkflow = {
      ...existing,
      ...ordinaryPatch,
      id: existing.id,
      createdAt: existing.createdAt,
      schemaVersion: 2,
      updatedAt: nextUpdatedAt,
    }
    // Publication is a projection of an immutable WorkflowVersion. Ordinary
    // draft edits must never mutate, rename, or invalidate the deployed
    // artifact; only an explicit publish/unpublish/rollback operation may
    // change it.
    workflow.interface = existing.interface
    workflow.published = existing.published

    await db.workflows.put(workflow)
    return { workflow, publicationInvalidated: false }
  })
}

/** Replace a full editor snapshot without trusting its publication envelope. */
export function replaceWorkflowWithPublication(
  workflow: VisualWorkflow,
  updatedAt: number,
  options?: WorkflowMutationOptions
): Promise<WorkflowMutationResult | undefined> {
  return updateWorkflowWithPublication(workflow.id, workflow, updatedAt, options)
}

/** Commit deletion of the workflow and generated Skill together with their tombstones. */
export async function deleteWorkflowWithPublication(workflowId: string): Promise<void> {
  const localAccountId = getActiveAccountId()
  const db = getDb()
  await db.transaction(
    "rw",
    db.workflows,
    db.skills,
    db.workflowDeployments,
    db.syncTombstones,
    async () => {
      const deployment = await db.workflowDeployments
        .where("[accountId+workflowId+environment]")
        .equals([localAccountId, workflowId, "production"])
        .first()
      if (deployment) {
        await db.workflowDeployments.put({
          ...deployment,
          status: "disabled",
          revision: deployment.revision + 1,
          updatedAt: Date.now(),
        })
      }
      const skill = await findWorkflowSkill(workflowId)
      if (skill) await deleteGeneratedSkill(skill.id)
      await recordTombstones("workflows", [workflowId])
      await db.workflows.delete(workflowId)
    }
  )
}

export interface WorkflowPublicationReconciliationResult {
  synchronized: number
  invalidated: number
  removedSkills: number
}

/**
 * Repair persisted publication projections at startup. This is intentionally
 * idempotent and shares the same contract comparison and Skill upsert path as
 * ordinary writes.
 */
export async function reconcileWorkflowPublications(): Promise<WorkflowPublicationReconciliationResult> {
  const db = getDb()
  const [workflowSnapshot, skillSnapshot, versionSnapshot, deploymentSnapshot] = await Promise.all([
    db.workflows.toArray(),
    db.skills.toArray(),
    db.workflowVersions.toArray(),
    db.workflowDeployments.toArray(),
  ])
  const needsReconciliation =
    workflowSnapshot.some((workflow) => Boolean(workflow.published)) ||
    versionSnapshot.length > 0 ||
    deploymentSnapshot.length > 0 ||
    skillSnapshot.some(
      (skill) => skill.kind === "workflow" || workflowIdFromSkillCanonicalId(skill.canonicalId)
    )
  if (!needsReconciliation) {
    return { synchronized: 0, invalidated: 0, removedSkills: 0 }
  }

  return db.transaction(
    "rw",
    [
      db.workflows,
      db.skills,
      db.skillResources,
      db.workflowVersions,
      db.workflowDeployments,
      db.syncTombstones,
    ],
    async () => {
      // Schedule both initial reads before awaiting either result. Some
      // IndexedDB implementations auto-commit a readwrite transaction as soon as
      // its request queue drains; a sequential read leaves a gap before the
      // second request and makes the reconciliation writes fail with
      // TransactionInactiveError.
      const [workflows, skills, versions, deployments] = await Promise.all([
        db.workflows.toArray(),
        db.skills.toArray(),
        db.workflowVersions.toArray(),
        db.workflowDeployments.toArray(),
      ])
      const workflowById = new Map(workflows.map((workflow) => [workflow.id, workflow]))
      const versionById = new Map(versions.map((version) => [version.id, version]))
      const deploymentById = new Map(deployments.map((deployment) => [deployment.id, deployment]))
      const skillByCanonicalId = new Map<string, Skill>()
      for (const skill of skills) {
        if (skill.canonicalId && !skillByCanonicalId.has(skill.canonicalId)) {
          skillByCanonicalId.set(skill.canonicalId, skill)
        }
      }

      const result: WorkflowPublicationReconciliationResult = {
        synchronized: 0,
        invalidated: 0,
        removedSkills: 0,
      }
      const activePublishedIds = new Set<string>()
      const deletedSkillIds = new Set<string>()

      for (const workflow of workflows) {
        if (!workflow.published) continue
        const canonicalId = workflowSkillCanonicalId(workflow.id)
        const existingSkill = skillByCanonicalId.get(canonicalId)

        const { versionId, deploymentId } = workflow.published
        const version = versionId ? versionById.get(versionId) : undefined
        const deployment = deploymentId ? deploymentById.get(deploymentId) : undefined
        if (
          version &&
          version.workflowId === workflow.id &&
          deployment?.status === "active" &&
          deployment.workflowId === workflow.id &&
          deployment.versionId === version.id
        ) {
          activePublishedIds.add(workflow.id)
          const canonicalWorkflow: VisualWorkflow = {
            ...version.definition,
            interface: version.interface,
            published: workflow.published,
          }
          if (workflowSkillNeedsSync(existingSkill, canonicalWorkflow)) {
            const synced = await syncWorkflowSkill(canonicalWorkflow, existingSkill)
            skillByCanonicalId.set(canonicalId, synced.skill)
            result.synchronized += 1
          }
          continue
        }

        const invalidated: VisualWorkflow = {
          ...workflow,
          interface: undefined,
          published: undefined,
          triggerCronState: undefined,
          updatedAt: nextRevision(workflow).to,
        }
        await db.workflows.put(invalidated)
        workflowById.set(workflow.id, invalidated)
        if (existingSkill) {
          await deleteGeneratedSkill(existingSkill.id)
          deletedSkillIds.add(existingSkill.id)
        }
        result.invalidated += 1
      }

      for (const skill of skills) {
        if (deletedSkillIds.has(skill.id)) continue
        const canonicalWorkflowId = workflowIdFromSkillCanonicalId(skill.canonicalId)
        if (canonicalWorkflowId) {
          // Canonical identity wins over stale generated fields from the
          // pre-repair snapshot. This also recognizes orphan projections whose
          // `kind` drifted away from "workflow".
          if (!activePublishedIds.has(canonicalWorkflowId)) {
            await deleteGeneratedSkill(skill.id)
            result.removedSkills += 1
          }
          continue
        }
        if (skill.kind !== "workflow") continue
        const workflow = skill.workflowId ? workflowById.get(skill.workflowId) : undefined
        if (!workflow || !activePublishedIds.has(workflow.id)) {
          await deleteGeneratedSkill(skill.id)
          result.removedSkills += 1
        }
      }

      return result
    }
  )
}
