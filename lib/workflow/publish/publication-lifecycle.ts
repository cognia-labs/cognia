/**
 * Workflow publication, staging promotion, and unpublish lifecycle operations.
 *
 * Derives callable input/output schemas, creates version snapshots and deployments,
 * runs promotion preflight checks, and synchronizes backing skill-catalog entries.
 */

import { WorkflowSaveConflictError } from "./save-conflict-error"
export { WorkflowSaveConflictError } from "./save-conflict-error"
import type { Skill } from "@cognia/agent-config-types"

import { captureDatabaseScope, getDb, withDbReopenRetry } from "@/lib/db/schema"
import { upsertSkillByCanonicalId, workflowSkillBody } from "@/lib/db/skills"
import { nextVersionSequence } from "@/lib/db/workflow-deployments"
import { recordTombstones } from "@/lib/db/tombstones"
import { getActiveAccountId, getOpenAccountDatabaseId } from "@/lib/accounts/active-account-id"
import {
  accountDatabaseName,
  encryptedAccountDatabaseName,
} from "@/lib/runtime/account-database-name"
import {
  encryptedRuntimeTargetDatabaseName,
  RuntimeTargetRegistry,
} from "@/lib/runtime/target-registry"
import { workflowContentOf } from "@/lib/workflow/definition/content"
import { derivePublishedInterface } from "@/lib/workflow/definition/published-interface"
import { assertWorkflowWritable } from "@/lib/workflow/definition/read-only"
import {
  activeDeploymentsForDeletion,
  assertDeletionSeen,
  type WorkflowDeletionScope,
} from "@/lib/workflow/publish/deletion-impact"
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
  workflowVersionDigest,
} from "@/lib/workflow/versioning/version-snapshot"
import type { WorkflowPromotionGatePolicy } from "@/types/workflow/host-fields"
import type {
  WorkflowDeployment,
  WorkflowVersion,
} from "@cognia/plugin-contract/types/workflow/deployment"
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

export interface PublishToProductionOptions extends PublishOptions {
  listExecutionHosts?: EvaluatePromotionPreflightInput["listExecutionHosts"]
}

function deploymentOf(
  accountId: string,
  workflowId: string,
  environment: string
): Promise<WorkflowDeployment | undefined> {
  return getDb()
    .workflowDeployments.where("[accountId+workflowId+environment]")
    .equals([accountId, workflowId, environment])
    .first()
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

function requiresPromotionChecks(policy: WorkflowPromotionGatePolicy | undefined): boolean {
  return Boolean(policy?.requireEval || policy?.requireHostReady || policy?.requireCredentialsReady)
}

/** Whether production selects this version or has selected it before. */
export function hasBeenInProduction(
  production: WorkflowDeployment | undefined,
  versionId: string
): boolean {
  return (
    production?.versionId === versionId ||
    production?.previousVersionIds?.includes(versionId) === true
  )
}

/**
 * Point production at a version, inside the caller's transaction (workflows,
 * skills, skillResources and workflowDeployments). Every way into production
 * ends here; what a version has to pass first is the caller's part.
 */
async function selectProductionVersion(input: {
  stored: VisualWorkflow
  version: WorkflowVersion
  production: WorkflowDeployment | undefined
  at: number
}): Promise<PublishWorkflowResult> {
  const { stored, version, production, at } = input
  const db = getDb()
  const { accountId, workflowId } = version
  const deploymentId = production?.id ?? workflowDeploymentId(accountId, workflowId, "production")
  const deploymentRevision = (production?.revision ?? 0) + 1
  const toolName = toolNameForWorkflow(version.definition)
  const published = { at, toolName, versionId: version.id, deploymentId, deploymentRevision }
  const previousVersionIds = [
    ...new Set([
      ...(production?.previousVersionIds ?? []),
      ...(production ? [production.versionId] : []),
    ]),
  ].filter((id) => id !== version.id)
  const draft = nextRevision(stored)
  await Promise.all([
    db.workflowDeployments.put({
      id: deploymentId,
      accountId,
      workflowId,
      environment: "production",
      versionId: version.id,
      ...(previousVersionIds.length > 0 ? { previousVersionIds } : {}),
      revision: deploymentRevision,
      status: "active",
      createdAt: production?.createdAt ?? at,
      updatedAt: at,
    }),
    db.workflows.put({
      ...stored,
      interface: version.interface,
      published,
      updatedAt: draft.to,
    }),
  ])
  const { skill, created } = await syncWorkflowSkill(
    { ...version.definition, interface: version.interface, published },
    await findWorkflowSkill(workflowId)
  )
  return {
    toolName,
    workflowInterface: version.interface,
    skillId: skill.id,
    created,
    versionId: version.id,
    deploymentId,
    deploymentRevision,
    draft,
  }
}

/**
 * Publish the saved draft straight to production. It is a first go-live like a
 * promotion, so the workflow's promotion gate applies: a gate that requires an
 * Eval cannot be met by a version that does not exist yet, and sends the draft
 * through staging.
 */
export async function publishWorkflowLifecycle(
  workflowId: string,
  at: number,
  { expectedUpdatedAt, listExecutionHosts, ...metadata }: PublishToProductionOptions = {}
): Promise<PublishWorkflowResult> {
  const localAccountId = getActiveAccountId()
  let checkedUpdatedAt = expectedUpdatedAt
  const draft = await getDb().workflows.get(workflowId)
  const policy = draft?.settings?.promotionGate
  if (draft && requiresPromotionChecks(policy)) {
    assertPublishableDraft(draft, expectedUpdatedAt)
    const preflight = await evaluateWorkflowPromotionPreflight({
      workflow: draft,
      targetEnvironment: "production",
      policy,
      now: at,
      listExecutionHosts,
    })
    if (!preflight.ok) throw new WorkflowPromotionBlockedError(preflight)
    // The checks hold for this draft and no other.
    checkedUpdatedAt = draft.updatedAt
  }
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
        const [stored, sequence, production] = await Promise.all([
          db.workflows.get(workflowId),
          nextVersionSequence(workflowId, db),
          deploymentOf(localAccountId, workflowId, "production"),
        ])
        if (!stored) throw new Error(`publishWorkflow: workflow ${workflowId} not found`)
        assertPublishableDraft(stored, checkedUpdatedAt)
        const version = createWorkflowVersion({
          workflow: stored,
          workflowInterface: derivePublishedInterface(stored),
          accountId: localAccountId,
          sequence,
          createdAt: at,
          ...metadata,
        })
        await db.workflowVersions.add(version)
        return selectProductionVersion({ stored, version, production, at })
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
  workflowId: string,
  seen: SeenPublication = {}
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
      assertSeenPublication(workflowId, seen, { production: deployment })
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

/**
 * What the caller has on screen. A change that somebody decided on for one
 * state is refused ({@link WorkflowPublicationChangedError}) once it is another.
 */
export interface SeenPublication {
  /** Revision of the production deployment, 0 when there is none. */
  productionRevision?: number
  /** The version `staging` selects. */
  stagingVersionId?: string
}

function assertSeenPublication(
  workflowId: string,
  seen: SeenPublication,
  now: { production?: WorkflowDeployment; staging?: WorkflowDeployment }
): void {
  const { productionRevision, stagingVersionId } = seen
  if (productionRevision !== undefined && productionRevision !== (now.production?.revision ?? 0)) {
    throw new WorkflowPublicationChangedError(workflowId)
  }
  const staged = now.staging?.status === "active" ? now.staging.versionId : undefined
  if (stagingVersionId !== undefined && stagingVersionId !== staged) {
    throw new WorkflowPublicationChangedError(workflowId)
  }
}

export interface PromoteWorkflowVersionOptions extends SeenPublication {
  /** The version to promote. Absent: the one `staging` selects. */
  versionId?: string
  /** The draft revision whose promotion gate the caller has on screen. */
  expectedUpdatedAt?: number
  listExecutionHosts?: EvaluatePromotionPreflightInput["listExecutionHosts"]
}

export interface PromoteWorkflowVersionResult extends PublishWorkflowResult {
  preflight: WorkflowPromotionPreflightReport
}

/** What the change was decided on, or checked against, is no longer there. */
export class WorkflowPublicationChangedError extends Error {
  constructor(readonly workflowId: string) {
    super(
      `The staging version, the production version or the promotion gate of workflow ` +
        `${workflowId} changed meanwhile. Nothing was done; look again.`
    )
    this.name = "WorkflowPublicationChangedError"
  }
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
        const [existing, sequence, existingStaging] = await Promise.all([
          db.workflows.get(workflowId),
          nextVersionSequence(workflowId, db),
          db.workflowDeployments
            .where("[accountId+workflowId+environment]")
            .equals([localAccountId, workflowId, "staging"])
            .first(),
        ])
        if (!existing) throw new Error(`publishWorkflowToStaging: workflow ${workflowId} not found`)
        assertPublishableDraft(existing, expectedUpdatedAt)

        const workflowInterface = derivePublishedInterface(existing)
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

/** The version a promotion is about, and everything its verdict depends on. */
async function readPromotionCandidate(
  workflowId: string,
  { versionId, expectedUpdatedAt, ...seen }: PromoteWorkflowVersionOptions
) {
  const localAccountId = getActiveAccountId()
  const db = getDb()
  const [stored, staging, production] = await Promise.all([
    db.workflows.get(workflowId),
    deploymentOf(localAccountId, workflowId, "staging"),
    deploymentOf(localAccountId, workflowId, "production"),
  ])
  if (!stored) throw new Error(`promoteWorkflow: workflow ${workflowId} not found`)
  assertWorkflowWritable(stored)
  if (expectedUpdatedAt !== undefined && stored.updatedAt !== expectedUpdatedAt) {
    throw new WorkflowSaveConflictError(workflowId, expectedUpdatedAt, stored.updatedAt, stored)
  }
  assertSeenPublication(workflowId, seen, { production, staging })
  const candidateId = versionId ?? (staging?.status === "active" ? staging.versionId : undefined)
  if (!candidateId) {
    throw new Error(`promoteWorkflow: workflow ${workflowId} has no active staging deployment`)
  }
  const version = await db.workflowVersions.get(candidateId)
  if (!version || version.workflowId !== workflowId || version.accountId !== localAccountId) {
    throw new Error(
      `promoteWorkflow: version ${candidateId} is not owned by workflow ${workflowId}`
    )
  }
  const policy = stored.settings.promotionGate ?? version.definition.settings.promotionGate
  return {
    stored,
    version,
    production,
    policy,
    checkedState: workflowVersionDigest({
      versionId: version.id,
      productionRevision: production?.revision ?? 0,
      policy: policy ?? null,
    }),
  }
}

/**
 * Check a version (graph, Eval, Host readiness, credentials) and put it into
 * production. The checks ask other Hosts and the credential store, so they run
 * before the transaction; the transaction then takes their verdict only for
 * exactly what they looked at.
 */
export async function promoteWorkflowVersionLifecycle(
  workflowId: string,
  at: number,
  options: PromoteWorkflowVersionOptions = {}
): Promise<PromoteWorkflowVersionResult> {
  const candidate = await readPromotionCandidate(workflowId, options)
  const preflight = await evaluateWorkflowPromotionPreflight({
    workflow: candidate.version.definition,
    versionId: candidate.version.id,
    targetEnvironment: "production",
    policy: candidate.policy,
    now: at,
    listExecutionHosts: options.listExecutionHosts,
  })
  if (!preflight.ok) throw new WorkflowPromotionBlockedError(preflight)

  const promoted = await withDbReopenRetry(() => {
    const db = getDb()
    return db.transaction(
      "rw",
      db.workflows,
      db.skills,
      db.skillResources,
      db.workflowVersions,
      db.workflowDeployments,
      async () => {
        // An unrelated edit saved meanwhile is fine: a version is not the draft.
        const { versionId } = options
        const current = await readPromotionCandidate(workflowId, { versionId })
        if (current.checkedState !== candidate.checkedState) {
          throw new WorkflowPublicationChangedError(workflowId)
        }
        return selectProductionVersion({ ...current, at })
      }
    )
  })
  return { ...promoted, preflight }
}

/**
 * Point production back at a version it has selected before. That version
 * passed the promotion gate then, and going back must work while a Host or an
 * Eval is out of reach, so only the graph rules are applied again: they are what
 * the runtime needs. A version that never was in production is a first go-live
 * and has to be promoted.
 */
export async function rollbackWorkflowLifecycle(
  workflowId: string,
  versionId: string,
  at: number,
  seen: SeenPublication = {}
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
      const [stored, version, production] = await Promise.all([
        db.workflows.get(workflowId),
        db.workflowVersions.get(versionId),
        deploymentOf(localAccountId, workflowId, "production"),
      ])
      if (!stored) throw new Error(`rollbackWorkflow: workflow ${workflowId} not found`)
      assertSeenPublication(workflowId, seen, { production })
      if (!version || version.workflowId !== workflowId || version.accountId !== localAccountId) {
        throw new Error(
          `rollbackWorkflow: version ${versionId} is not owned by workflow ${workflowId}`
        )
      }
      if (!hasBeenInProduction(production, versionId)) {
        throw new Error(
          `rollbackWorkflow: version ${versionId} has never been in production; promote it instead`
        )
      }
      assertWorkflowPublishable(version.definition)
      return selectProductionVersion({ stored, version, production, at })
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
  /** Sees the stored row in the write's transaction; throwing refuses the write. */
  checkStored?: (stored: VisualWorkflow) => void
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
    options?.checkStored?.(existing)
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

/**
 * Replace a full editor snapshot without trusting its publication envelope.
 * Content the snapshot no longer has goes from the row as well.
 */
export function replaceWorkflowWithPublication(
  workflow: VisualWorkflow,
  updatedAt: number,
  options?: WorkflowMutationOptions
): Promise<WorkflowMutationResult | undefined> {
  return updateWorkflowWithPublication(
    workflow.id,
    { ...workflow, ...workflowContentOf(workflow) },
    updatedAt,
    options
  )
}

/**
 * Commit deletion of the workflow and its generated Skill together with their
 * tombstones, and close every door it could still be started through: the
 * deployment of each environment, and its Apps, which keep their records but
 * offer no release any more. The versions stay, because a release of another
 * workflow's App may have locked one as a sub-workflow.
 *
 * With `seen`, throws `WorkflowDeletionChangedError` and deletes nothing
 * when that would take away more than the decider was shown.
 */
export async function deleteWorkflowWithPublication(
  workflowId: string,
  { seen }: { seen?: WorkflowDeletionScope } = {}
): Promise<void> {
  const localAccountId = getActiveAccountId()
  const db = getDb()
  await db.transaction(
    "rw",
    [
      db.workflows,
      db.skills,
      db.workflowDeployments,
      db.workflowApps,
      db.workflowRuns,
      db.syncTombstones,
    ],
    async () => {
      if (seen) await assertDeletionSeen(workflowId, seen)
      const at = Date.now()
      const deployments = await activeDeploymentsForDeletion(db, [workflowId])
      const apps = await db.workflowApps
        .where("[accountId+workflowId]")
        .equals([localAccountId, workflowId])
        .toArray()
      await Promise.all([
        db.workflowDeployments.bulkPut(
          deployments.map((row) => ({
            ...row,
            status: "disabled" as const,
            revision: row.revision + 1,
            updatedAt: at,
          }))
        ),
        db.workflowApps.bulkPut(
          apps
            .filter((app) => app.currentReleaseId)
            .map(({ currentReleaseId: _offline, ...app }) => ({
              ...app,
              publicationRevision: app.publicationRevision + 1,
              updatedAt: at,
            }))
        ),
      ])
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

// Seeding precedes the runtime snapshot on unlock. A paired target mirrors the
// Host's publication and deployment, but only the Host holds workflowVersions.
async function ownsWorkflowPublications(databaseName: string): Promise<boolean> {
  const accountId = getOpenAccountDatabaseId()
  if (
    !accountId ||
    databaseName === accountDatabaseName(accountId) ||
    databaseName === encryptedAccountDatabaseName(accountId)
  )
    return true
  const registry = new RuntimeTargetRegistry()
  try {
    const target = await registry.getActiveTarget(accountId)
    return (
      target?.kind === "standalone" &&
      databaseName === encryptedRuntimeTargetDatabaseName(accountId, target.id)
    )
  } finally {
    registry.close()
  }
}

/**
 * Repair persisted publication projections at startup. This is intentionally
 * idempotent and shares the same contract comparison and Skill upsert path as
 * ordinary writes.
 */
export async function reconcileWorkflowPublications(): Promise<WorkflowPublicationReconciliationResult> {
  const db = getDb()
  const scope = captureDatabaseScope()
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
  scope.assertActive()
  const shouldRepair = needsReconciliation && (await ownsWorkflowPublications(db.name))
  scope.assertActive()
  if (!shouldRepair) {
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
