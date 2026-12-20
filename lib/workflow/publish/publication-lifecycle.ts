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

/** Scan the canvas for its declared callable input/output schemas. */
export function derivePublishedInterface(workflow: VisualWorkflow): WorkflowInterface {
  let inputSchema: Record<string, unknown> | undefined
  let outputSchema: Record<string, unknown> | undefined
  const hasProps = (schema: unknown): schema is Record<string, unknown> =>
    Boolean(schema) && typeof schema === "object" && Object.keys(schema as object).length > 0

  for (const node of workflow.nodes) {
    const params = (node.data?.params ?? {}) as Record<string, unknown>
    if (node.type === "trigger.manual" && hasProps(params.inputSchema)) {
      inputSchema = params.inputSchema
    }
    if (node.type === "io.output" && hasProps(params.outputSchema)) {
      outputSchema = params.outputSchema
    }
  }

  return {
    ...(inputSchema ? { inputSchema } : {}),
    ...(outputSchema ? { outputSchema } : {}),
  }
}

function normalizeStoredValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeStoredValue)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, nested]) => nested !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, normalizeStoredValue(nested)])
  )
}

/** Key-order-independent equality matching the JSON value Dexie persists. */
export function workflowInterfacesEqual(
  left: WorkflowInterface | undefined,
  right: WorkflowInterface | undefined
): boolean {
  return (
    JSON.stringify(normalizeStoredValue(left ?? {})) ===
    JSON.stringify(normalizeStoredValue(right ?? {}))
  )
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

export interface PublishWorkflowResult {
  toolName: string
  workflowInterface: WorkflowInterface
  skillId: string
  created: boolean
  versionId: string
  deploymentId: string
  deploymentRevision: number
}

/** Explicitly publish or re-publish a workflow and its generated Skill. */
export async function publishWorkflowLifecycle(
  workflowId: string,
  at: number,
  metadata: { versionName?: string; releaseNotes?: string; createdBy?: string } = {}
): Promise<PublishWorkflowResult> {
  const skillBeforePublish = await findWorkflowSkill(workflowId)
  const localAccountId = getActiveAccountId()
  try {
    return await withDbReopenRetry(() => {
      const db = getDb()
      return db.transaction(
        "rw",
        db.workflows,
        db.skills,
        db.skillResources,
        db.workflowVersions,
        db.workflowDeployments,
        () =>
          Promise.all([
            db.workflows.get(workflowId),
            db.skills.toArray(),
            db.workflowVersions.where("workflowId").equals(workflowId).sortBy("sequence"),
            db.workflowDeployments
              .where("[accountId+workflowId+environment]")
              .equals([localAccountId, workflowId, "production"])
              .first(),
          ]).then(([existing, skills, versions, existingDeployment]) => {
            if (!existing) throw new Error(`publishWorkflow: workflow ${workflowId} not found`)
            // A derived workflow is not its own definition: publishing it would
            // mint a second skill for the playbook skill it came from.
            assertWorkflowWritable(existing)

            // The saved row is what becomes the version, so the gate runs on
            // it — never on an editor buffer the write may not have carried.
            assertWorkflowPublishable(existing)
            const workflowInterface = derivePublishedInterface(existing)
            const toolName = toolNameForWorkflow(existing)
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
              existingDeployment?.id ??
              workflowDeploymentId(localAccountId, workflowId, "production")
            const deploymentRevision = (existingDeployment?.revision ?? 0) + 1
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
              updatedAt: Date.now(),
            }
            const canonicalId = workflowSkillCanonicalId(workflowId)
            const existingSkill = skills.find((skill) => skill.canonicalId === canonicalId)
            return Promise.all([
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
              .then(() => syncWorkflowSkill(workflow, existingSkill))
              .then(({ skill, created }) => ({
                toolName,
                workflowInterface,
                skillId: skill.id,
                created,
                versionId: version.id,
                deploymentId,
                deploymentRevision,
              }))
          })
      )
    })
  } catch (error) {
    // fake-indexeddb can report a late PrematureCommitError after both writes
    // are already durable. Accept that race only when the full publication
    // projection (workflow contract + generated Skill) is present and exact.
    const db = getDb()
    const [workflow, skill] = await Promise.all([
      db.workflows.get(workflowId),
      findWorkflowSkill(workflowId),
    ])
    if (!workflow || !skill) throw error
    const workflowInterface = derivePublishedInterface(workflow)
    const toolName = toolNameForWorkflow(workflow)
    if (
      workflow.published?.at !== at ||
      workflow.published.toolName !== toolName ||
      !workflow.published.versionId ||
      !workflow.published.deploymentId ||
      workflow.published.deploymentRevision === undefined ||
      !workflowInterfacesEqual(workflow.interface, workflowInterface) ||
      workflowSkillNeedsSync(skill, workflow)
    ) {
      throw error
    }
    return {
      toolName,
      workflowInterface,
      skillId: skill.id,
      created: skillBeforePublish === undefined,
      versionId: workflow.published.versionId,
      deploymentId: workflow.published.deploymentId,
      deploymentRevision: workflow.published.deploymentRevision,
    }
  }
}

/**
 * Delete a generated workflow Skill inside the caller's transaction, which
 * must include `syncTombstones`. Paired clients mirror `skills` and learn about
 * a delete only from the tombstone, so an unpublished workflow's Skill would
 * otherwise stay callable-looking on every paired phone.
 */
async function deleteGeneratedSkill(skillId: string): Promise<void> {
  await getDb().skills.delete(skillId)
  await recordTombstones("skills", [skillId])
}

/** Explicitly remove a workflow's callable contract and generated Skill. */
export async function unpublishWorkflowLifecycle(workflowId: string): Promise<void> {
  const localAccountId = getActiveAccountId()
  const db = getDb()
  await db.transaction(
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
      if (stored) {
        await db.workflows.put({
          ...stored,
          interface: undefined,
          published: undefined,
          updatedAt: Date.now(),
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
  secretResolver?: EvaluatePromotionPreflightInput["secretResolver"]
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
  metadata: { versionName?: string; releaseNotes?: string; createdBy?: string } = {}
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
        assertWorkflowWritable(existing)
        assertWorkflowPublishable(existing)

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
    secretResolver: options.secretResolver,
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
        const nextDraft: VisualWorkflow = {
          ...currentDraft,
          interface: version.interface,
          published,
          updatedAt: Math.max(Date.now(), currentDraft.updatedAt + 1),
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
      const draft: VisualWorkflow = {
        ...stored,
        interface: version.interface,
        published,
        updatedAt: Date.now(),
      }

      await Promise.all([
        db.workflowDeployments.put({
          ...deployment,
          versionId: version.id,
          revision: deploymentRevision,
          status: "active",
          updatedAt: at,
        }),
        db.workflows.put(draft),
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
      await db.workflows.delete(workflowId)
      await recordTombstones("workflows", [workflowId])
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

        if (workflow.published.versionId) {
          const version = versionById.get(workflow.published.versionId)
          const deployment = workflow.published.deploymentId
            ? deploymentById.get(workflow.published.deploymentId)
            : undefined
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
            updatedAt: Date.now(),
          }
          await db.workflows.put(invalidated)
          workflowById.set(workflow.id, invalidated)
          if (existingSkill) {
            await deleteGeneratedSkill(existingSkill.id)
            deletedSkillIds.add(existingSkill.id)
          }
          result.invalidated += 1
          continue
        }

        // Compatibility path for a pre-v144 publication that has not yet been
        // backfilled. Only legacy rows derive their contract from the live graph.
        const derivedInterface = derivePublishedInterface(workflow)

        if (!workflowInterfacesEqual(workflow.interface, derivedInterface)) {
          const invalidated: VisualWorkflow = {
            ...workflow,
            interface: undefined,
            published: undefined,
            updatedAt: Date.now(),
          }
          await db.workflows.put(invalidated)
          workflowById.set(workflow.id, invalidated)
          if (existingSkill) {
            await deleteGeneratedSkill(existingSkill.id)
            deletedSkillIds.add(existingSkill.id)
          }
          result.invalidated += 1
          continue
        }

        activePublishedIds.add(workflow.id)
        const canonicalWorkflow: VisualWorkflow = {
          ...workflow,
          interface: derivedInterface,
          published: {
            at: workflow.published.at,
            toolName: toolNameForWorkflow(workflow),
          },
        }
        if (
          !workflowInterfacesEqual(workflow.interface, canonicalWorkflow.interface) ||
          workflow.published.toolName !== canonicalWorkflow.published?.toolName
        ) {
          await db.workflows.put(canonicalWorkflow)
          workflowById.set(workflow.id, canonicalWorkflow)
        }
        if (workflowSkillNeedsSync(existingSkill, canonicalWorkflow)) {
          const synced = await syncWorkflowSkill(canonicalWorkflow, existingSkill)
          skillByCanonicalId.set(canonicalId, synced.skill)
          result.synchronized += 1
        }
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
