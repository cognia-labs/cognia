const mockCredentialStatus = jest.fn(async (): Promise<{ id: string; origin: string }[]> => [])
jest.mock("@/lib/workflow/credentials/credential-gateway", () => ({
  workflowCredentialStatus: () => mockCredentialStatus(),
}))

import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { RuntimeTargetRegistry } from "@/lib/runtime/target-registry"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  createWorkflow,
  deleteWorkflow,
  getWorkflow,
  replaceWorkflow,
  updateWorkflow,
  type WorkflowPatch,
} from "@/lib/db/workflows"
import { createSkill } from "@/lib/db/skills"
import { duplicateAuthoredWorkflow } from "@/lib/workflow/remote/host-writes"
import { createResource } from "@/lib/db/skill-resources"
import {
  promoteWorkflowVersion,
  publishWorkflow,
  publishWorkflowToStaging,
  rollbackWorkflow,
  unpublishWorkflow,
  workflowSkillCanonicalId,
} from "./publish-workflow"
import { WorkflowPromotionBlockedError } from "./promotion-preflight"
import { WorkflowPublishBlockedError } from "./publish-validation"
import { getWorkflowDeployment, listWorkflowVersionPage } from "@/lib/db/workflow-deployments"
import { deleteWorkflowVersion } from "@/lib/workflow/versioning/version-workbench"
import {
  deleteWorkflowWithPublication,
  reconcileWorkflowPublications,
  unpublishWorkflowLifecycle,
  WorkflowPublicationChangedError,
  WorkflowSaveConflictError,
} from "./publication-lifecycle"
import { WorkflowReadOnlyError } from "@/lib/workflow/definition/read-only"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import type { WorkflowApp } from "@/types/workflow/app"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  mockCredentialStatus.mockReset().mockResolvedValue([])
  await dbFixture.restore()
})
afterAll(dbFixture.dispose)

async function skillTombstone(skillId: string) {
  return getDb().syncTombstones.get(["skills", skillId])
}

function nodesWithInputSchema(inputSchema: Record<string, unknown>): VisualWorkflow["nodes"] {
  return [
    {
      id: "n_start",
      type: "trigger.manual",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: "start", params: { inputSchema } },
    },
  ]
}

describe("workflow publication lifecycle", () => {
  it("keeps the deployed version active when an editor save changes the draft contract", async () => {
    const originalSchema = {
      type: "object",
      properties: { topic: { type: "string" } },
      required: ["topic"],
    }
    const workflow = await createWorkflow({
      name: "Summarizer",
      nodes: nodesWithInputSchema(originalSchema),
      edges: [],
    })
    const published = await publishWorkflow(workflow.id, 123)

    const result = await replaceWorkflow({
      ...(await getWorkflow(workflow.id))!,
      nodes: nodesWithInputSchema({
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      }),
    })

    expect(result.publicationInvalidated).toBe(false)
    expect(result.workflow.published?.versionId).toBe(published.versionId)
    expect(result.workflow.interface).toEqual({ inputSchema: originalSchema })
    expect((await getWorkflow(workflow.id))?.published?.versionId).toBe(published.versionId)
    expect(await getDb().skills.get(published.skillId)).toBeDefined()
    expect((await getDb().workflowVersions.get(published.versionId))?.interface).toEqual({
      inputSchema: originalSchema,
    })
  })

  it("deletes the generated skill with its published workflow", async () => {
    const workflow = await createWorkflow({
      name: "Disposable",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })
    const published = await publishWorkflow(workflow.id, 123)
    await getDb().workflows.update(workflow.id, { published: undefined })

    await deleteWorkflow(workflow.id)

    expect(await getWorkflow(workflow.id)).toBeUndefined()
    expect(await getDb().skills.get(published.skillId)).toBeUndefined()
    expect(await getDb().workflowDeployments.get(published.deploymentId)).toMatchObject({
      status: "disabled",
      revision: 2,
    })
  })

  it("disables the deployment even when the legacy publication projection is missing", async () => {
    const workflow = await createWorkflow({
      name: "Projectionless",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })
    const published = await publishWorkflow(workflow.id, 123)
    await getDb().workflows.update(workflow.id, { published: undefined })

    await unpublishWorkflow(workflow.id)

    expect(await getDb().workflowDeployments.get(published.deploymentId)).toMatchObject({
      status: "disabled",
      revision: 2,
    })
    expect(await getDb().skills.get(published.skillId)).toBeUndefined()
  })

  it("tombstones the generated skill when a workflow is unpublished", async () => {
    const workflow = await createWorkflow({
      name: "Unpublish tombstone",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })
    const published = await publishWorkflow(workflow.id, 123)
    expect(await skillTombstone(published.skillId)).toBeUndefined()

    await unpublishWorkflowLifecycle(workflow.id)

    expect(await getDb().skills.get(published.skillId)).toBeUndefined()
    expect(await skillTombstone(published.skillId)).toMatchObject({
      table: "skills",
      id: published.skillId,
      deletedAt: expect.any(Number),
    })
    expect(await getWorkflow(workflow.id)).toBeDefined()
  })

  it("records no skill tombstone when unpublishing a workflow without a generated skill", async () => {
    const workflow = await createWorkflow({
      name: "Never published",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })

    await unpublishWorkflowLifecycle(workflow.id)

    expect(await getDb().syncTombstones.where("table").equals("skills").count()).toBe(0)
  })

  it("tombstones the generated skill when a published workflow is deleted", async () => {
    const workflow = await createWorkflow({
      name: "Delete tombstone",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })
    const published = await publishWorkflow(workflow.id, 123)

    await deleteWorkflowWithPublication(workflow.id)

    expect(await getDb().syncTombstones.get(["workflows", workflow.id])).toBeDefined()
    expect(await getWorkflow(workflow.id)).toBeUndefined()
    expect(await getDb().skills.get(published.skillId)).toBeUndefined()
    expect(await skillTombstone(published.skillId)).toMatchObject({
      table: "skills",
      id: published.skillId,
      deletedAt: expect.any(Number),
    })
  })

  // Staging used to stay active and went on admitting runs of a deleted workflow.
  it("closes every environment and takes the Apps of a deleted workflow offline", async () => {
    const [workflow, other] = await Promise.all([
      createWorkflow({ name: "Gone", nodes: nodesWithInputSchema({}), edges: [] }),
      createWorkflow({ name: "Kept", nodes: nodesWithInputSchema({}), edges: [] }),
    ])
    for (const { id } of [workflow, other]) {
      await publishWorkflow(id, 100)
      await publishWorkflowToStaging(id, 110)
    }
    const app = (id: string, workflowId: string) =>
      ({
        id,
        accountId: getActiveAccountId(),
        workflowId,
        slug: id,
        currentReleaseId: `release_${id}`,
        publicationRevision: 3,
        updatedAt: 1,
      }) as unknown as WorkflowApp
    await getDb().workflowApps.bulkPut([app("app_gone", workflow.id), app("app_kept", other.id)])

    await deleteWorkflowWithPublication(workflow.id)

    const statuses = async (workflowId: string) =>
      Object.fromEntries(
        (await getDb().workflowDeployments.where({ workflowId }).toArray()).map((row) => [
          row.environment,
          row.status,
        ])
      )
    expect(await statuses(workflow.id)).toEqual({ production: "disabled", staging: "disabled" })
    expect(await statuses(other.id)).toEqual({ production: "active", staging: "active" })
    const offline = await getDb().workflowApps.get("app_gone")
    expect(offline).toMatchObject({ slug: "app_gone", publicationRevision: 4 })
    expect(offline).not.toHaveProperty("currentReleaseId")
    expect(await getDb().workflowApps.get("app_kept")).toMatchObject({
      currentReleaseId: "release_app_kept",
    })
  })

  it("tombstones an orphan generated skill removed by reconciliation", async () => {
    const orphan = await createSkill({
      name: "Orphan tombstone",
      description: "Orphan workflow skill",
      content: "orphan",
      canonicalId: workflowSkillCanonicalId("wf_gone"),
      kind: "markdown",
      source: "generated",
    })

    expect(await reconcileWorkflowPublications()).toMatchObject({ removedSkills: 1 })

    expect(await getDb().skills.get(orphan.id)).toBeUndefined()
    expect(await skillTombstone(orphan.id)).toMatchObject({ table: "skills", id: orphan.id })
  })

  it("duplicates published workflows as unpublished definitions", async () => {
    const workflow = await createWorkflow({
      name: "Published source",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })
    await publishWorkflow(workflow.id, 123)

    const duplicate = await duplicateAuthoredWorkflow(workflow.id)

    expect(duplicate.published).toBeUndefined()
    expect(
      (await getDb().skills.toArray()).some(
        (skill) => skill.canonicalId === workflowSkillCanonicalId(duplicate.id)
      )
    ).toBe(false)
  })

  it("preserves publication when schema object keys are reordered", async () => {
    const workflow = await createWorkflow({
      name: "Stable contract",
      nodes: nodesWithInputSchema({
        type: "object",
        properties: {
          topic: { type: "string", description: "Topic" },
          limit: { type: "number" },
        },
      }),
      edges: [],
    })
    const published = await publishWorkflow(workflow.id, 123)
    const saved = (await getWorkflow(workflow.id))!

    const result = await replaceWorkflow({
      ...saved,
      nodes: nodesWithInputSchema({
        properties: {
          limit: { type: "number" },
          topic: { description: "Topic", type: "string" },
        },
        type: "object",
      }),
    })

    expect(result.publicationInvalidated).toBe(false)
    expect(result.workflow.published).toMatchObject({ at: 123, toolName: "wf_stable_contract" })
    expect(await getDb().skills.get(published.skillId)).toBeDefined()
  })

  it("preserves publication for implementation-only graph edits", async () => {
    const schema = { type: "object", properties: { topic: { type: "string" } } }
    const workflow = await createWorkflow({
      name: "Stable implementation",
      nodes: nodesWithInputSchema(schema),
      edges: [],
    })
    const published = await publishWorkflow(workflow.id, 123)
    const originalSkill = await getDb().skills.get(published.skillId)

    const result = await replaceWorkflow({
      ...(await getWorkflow(workflow.id))!,
      nodes: [
        ...nodesWithInputSchema(schema),
        {
          id: "n_prompt",
          type: "ai.prompt",
          typeVersion: 2,
          position: { x: 200, y: 0 },
          data: { label: "Prompt", params: { prompt: "Summarize" } },
        },
      ],
    })

    expect(result.publicationInvalidated).toBe(false)
    expect(result.workflow.published).toMatchObject({
      at: 123,
      toolName: "wf_stable_implementation",
    })
    expect(await getDb().skills.get(published.skillId)).toEqual(originalSkill)
  })

  it("idempotently reconciles missing, stale, drifted, and orphan projections", async () => {
    const schema = { type: "object", properties: { topic: { type: "string" } } }

    const missing = await createWorkflow({
      name: "Missing skill",
      nodes: nodesWithInputSchema(schema),
      edges: [],
    })
    const missingPublication = await publishWorkflow(missing.id, 10)
    await getDb().skills.delete(missingPublication.skillId)

    const stale = await createWorkflow({
      name: "Current name",
      description: "Current description",
      nodes: nodesWithInputSchema(schema),
      edges: [],
    })
    const stalePublication = await publishWorkflow(stale.id, 20)
    await getDb().skills.update(stalePublication.skillId, {
      name: "Stale name",
      description: "Stale description",
      content: "stale body",
      kind: "markdown",
      workflowId: "wf_wrong",
      status: "disabled",
      usageCount: 7,
    })

    const drifted = await createWorkflow({
      name: "Drifted contract",
      nodes: nodesWithInputSchema(schema),
      edges: [],
    })
    const driftedPublication = await publishWorkflow(drifted.id, 30)
    await getDb().workflows.update(drifted.id, {
      nodes: nodesWithInputSchema({
        type: "object",
        properties: { url: { type: "string" } },
      }),
    })

    const orphan = await createSkill({
      name: "Orphan",
      description: "Orphan workflow skill",
      content: "orphan",
      canonicalId: workflowSkillCanonicalId("wf_missing"),
      kind: "markdown",
      source: "generated",
    })

    expect(await reconcileWorkflowPublications()).toEqual({
      synchronized: 2,
      invalidated: 0,
      removedSkills: 1,
    })

    const missingSkill = (await getDb().skills.toArray()).find(
      (skill) => skill.canonicalId === workflowSkillCanonicalId(missing.id)
    )
    expect(missingSkill?.name).toBe("Missing skill")

    const repairedStale = await getDb().skills.get(stalePublication.skillId)
    expect(repairedStale).toMatchObject({
      id: stalePublication.skillId,
      name: "Current name",
      description: "Current description",
      kind: "workflow",
      workflowId: stale.id,
      status: "disabled",
      usageCount: 7,
    })

    expect((await getWorkflow(drifted.id))?.published?.versionId).toBe(driftedPublication.versionId)
    expect((await getWorkflow(drifted.id))?.interface).toEqual({ inputSchema: schema })
    expect(await getDb().skills.get(driftedPublication.skillId)).toBeDefined()
    expect(await getDb().skills.get(orphan.id)).toBeUndefined()

    expect(await reconcileWorkflowPublications()).toEqual({
      synchronized: 0,
      invalidated: 0,
      removedSkills: 0,
    })
  })

  it.each([
    { mounted: "host", selected: "host", invalidated: 0 },
    { mounted: "host", selected: "standalone", invalidated: 0 },
    { mounted: "standalone", selected: "standalone", invalidated: 1 },
  ] as const)(
    "repairs only owned publications during startup with $mounted mounted and $selected selected",
    async ({ mounted, selected, invalidated }) => {
      const accountId = "acct_workflow_mirror"
      const registry = new RuntimeTargetRegistry()
      const host = await registry.addTarget({
        accountId,
        id: "desk",
        label: "Desktop",
        kind: "companion",
        hostKind: "desktop",
      })
      const targets = { host, standalone: await registry.ensureStandaloneTarget(accountId) }
      await registry.activateTarget(accountId, targets[selected].id)
      activateAccountDatabase(accountId, targets[mounted].id)
      try {
        activateAccountContentCipher(
          await AccountContentCipher.createForTesting(accountId, getDb().name)
        )
        const workflow = await createWorkflow({
          name: "Paired workflow",
          nodes: nodesWithInputSchema({ type: "object" }),
          edges: [],
        })
        const published = {
          at: 10,
          toolName: "wf_guide",
          versionId: "host-version",
          deploymentId: "desktop-production",
          deploymentRevision: 1,
        }
        await getDb().workflows.update(workflow.id, { published })
        await getDb().workflowDeployments.put({
          id: published.deploymentId,
          accountId,
          workflowId: workflow.id,
          environment: "production",
          versionId: published.versionId,
          revision: 1,
          status: "active",
          createdAt: 10,
          updatedAt: 10,
        })
        const skill = await createSkill({
          name: "Guide",
          description: "Host publication",
          content: "Guide",
          canonicalId: workflowSkillCanonicalId(workflow.id),
          kind: "workflow",
          source: "generated",
        })
        expect(await getDb().workflowVersions.count()).toBe(0)
        expect(await reconcileWorkflowPublications()).toEqual({
          synchronized: 0,
          invalidated,
          removedSkills: 0,
        })
        expect((await getWorkflow(workflow.id))?.published).toEqual(
          invalidated ? undefined : published
        )
        expect(await getDb().skills.get(skill.id)).toEqual(invalidated ? undefined : skill)
        if (!invalidated) expect(await skillTombstone(skill.id)).toBeUndefined()
      } finally {
        await getDb().delete()
        lockAccountContentCipher()
        clearAccountDatabaseSelection()
        await registry.deleteAccountTargets(accountId)
        registry.close()
      }
    }
  )

  it.each(["standalone", "companion"] as const)(
    "does not mark a stale %s reconciliation complete if the database changes during target resolution",
    async (kind) => {
      const accountId = "acct_workflow_switch"
      const registry = new RuntimeTargetRegistry()
      const local = await registry.ensureStandaloneTarget(accountId)
      const paired = await registry.addTarget({
        accountId,
        id: "desk",
        label: "Desktop",
        kind: "companion",
        hostKind: "desktop",
      })
      const [source, next] = kind === "standalone" ? [local, paired] : [paired, local]
      await registry.activateTarget(accountId, source.id)
      activateAccountDatabase(accountId, source.id)
      const lookup = RuntimeTargetRegistry.prototype.getActiveTarget
      const read = jest.spyOn(RuntimeTargetRegistry.prototype, "getActiveTarget")
      try {
        activateAccountContentCipher(
          await AccountContentCipher.createForTesting(accountId, getDb().name)
        )
        const workflow = await createWorkflow({ name: "Switching targets", nodes: [], edges: [] })
        const published = { at: 10, toolName: "wf_guide", versionId: "prior-version" }
        await getDb().workflows.update(workflow.id, { published })
        read.mockImplementationOnce(async (id) => {
          const active = await lookup.call(registry, id)
          activateAccountDatabase(accountId, next.id)
          return active
        })
        await expect(reconcileWorkflowPublications()).rejects.toMatchObject({
          code: "database_scope_changed",
        })
        activateAccountDatabase(accountId, source.id)
        expect((await getWorkflow(workflow.id))?.published).toEqual(published)
      } finally {
        read.mockRestore()
        activateAccountDatabase(accountId, source.id)
        await getDb().delete()
        lockAccountContentCipher()
        clearAccountDatabaseSelection()
        await registry.deleteAccountTargets(accountId)
        registry.close()
      }
    }
  )

  it("clears a publication that names no version, with its Skill", async () => {
    const workflow = await createWorkflow({
      name: "No version",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })
    const { skillId } = await publishWorkflow(workflow.id, 10)
    await getDb().workflowVersions.clear()
    await getDb().workflowDeployments.clear()
    await getDb().workflows.update(workflow.id, { published: { at: 10, toolName: "wf_x" } })

    expect(await reconcileWorkflowPublications()).toEqual({
      synchronized: 0,
      invalidated: 1,
      removedSkills: 0,
    })
    expect((await getWorkflow(workflow.id))?.published).toBeUndefined()
    expect(await getDb().skills.get(skillId)).toBeUndefined()
  })

  it("rolls back publication metadata when its Skill update fails", async () => {
    const workflow = await createWorkflow({
      name: "Atomic publication",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })
    const first = await publishWorkflow(workflow.id, 10)
    const beforeWorkflow = await getWorkflow(workflow.id)
    const beforeSkill = await getDb().skills.get(first.skillId)
    const update = jest
      .spyOn(getDb().skills, "update")
      .mockRejectedValueOnce(new Error("skill write failed"))

    await expect(publishWorkflow(workflow.id, 20)).rejects.toThrow("skill write failed")
    update.mockRestore()

    expect(await getWorkflow(workflow.id)).toEqual(beforeWorkflow)
    expect(await getDb().skills.get(first.skillId)).toEqual(beforeSkill)
  })

  it("re-publishes an existing generated Skill without escaping the resource transaction", async () => {
    const workflow = await createWorkflow({
      name: "Resource transaction",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })
    const first = await publishWorkflow(workflow.id, 10)
    const resource = await createResource({
      skillId: first.skillId,
      kind: "reference",
      name: "notes.md",
      path: "references/notes.md",
      content: "keep me",
    })

    const second = await publishWorkflow(workflow.id, 20)

    expect(second.skillId).toBe(first.skillId)
    expect(await getDb().skillResources.get(resource.id)).toMatchObject({
      skillId: first.skillId,
      content: "keep me",
    })
  })
  it("refuses to activate a saved graph with parameter errors and mints nothing", async () => {
    const workflow = await createWorkflow({
      name: "Broken prompt",
      nodes: [
        ...nodesWithInputSchema({ type: "object" }),
        {
          id: "n_prompt",
          type: "ai.prompt",
          typeVersion: 2,
          position: { x: 200, y: 0 },
          // The editor reports `userPrompt` as required here.
          data: { label: "prompt", params: {} },
        },
      ],
      edges: [{ id: "e1", source: "n_start", target: "n_prompt" }],
    })

    const refusal = await publishWorkflow(workflow.id, 10).catch((error: unknown) => error)

    expect(refusal).toBeInstanceOf(WorkflowPublishBlockedError)
    expect((refusal as WorkflowPublishBlockedError).problems).toContainEqual(
      expect.objectContaining({ code: "nodeParam", nodeId: "n_prompt", field: "userPrompt" })
    )
    expect(await getDb().workflowVersions.where("workflowId").equals(workflow.id).count()).toBe(0)
    expect(await getDb().workflowDeployments.toArray()).toEqual([])
    expect((await getWorkflow(workflow.id))?.published).toBeUndefined()
  })

  it("refuses a rollback to a version that would no longer pass the publish gate", async () => {
    const workflow = await createWorkflow({
      name: "Rollback gate",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })
    const first = await publishWorkflow(workflow.id, 10)
    await publishWorkflow(workflow.id, 20)
    // A version minted before a rule existed: simulate it by corrupting v1.
    const version = (await getDb().workflowVersions.get(first.versionId))!
    await getDb().workflowVersions.put({
      ...version,
      definition: {
        ...version.definition,
        nodes: [
          ...version.definition.nodes,
          {
            id: "n_prompt",
            type: "ai.prompt",
            typeVersion: 2,
            position: { x: 200, y: 0 },
            data: { label: "prompt", params: {} },
          },
        ],
      },
    })
    const before = await getDb().workflowDeployments.toArray()

    await expect(rollbackWorkflow(workflow.id, first.versionId, 30)).rejects.toBeInstanceOf(
      WorkflowPublishBlockedError
    )
    expect(await getDb().workflowDeployments.toArray()).toEqual(before)
  })
})

describe("the draft revision a version is minted from", () => {
  const draft = () =>
    createWorkflow({
      name: "Shown",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })

  it("mints nothing from a draft saved after the revision the caller shows", async () => {
    const shown = await draft()
    const elsewhere = await replaceWorkflow({ ...shown, name: "Saved elsewhere" })
    const revision = { expectedUpdatedAt: shown.updatedAt }

    for (const publish of [publishWorkflow, publishWorkflowToStaging]) {
      await expect(publish(shown.id, 10, revision)).rejects.toMatchObject({
        name: "WorkflowSaveConflictError",
        currentWorkflow: elsewhere.workflow,
      })
    }
    expect(await getDb().workflowVersions.count()).toBe(0)
    expect(await getDb().workflowDeployments.count()).toBe(0)

    const { versionId } = await publishWorkflow(shown.id, 10, {
      expectedUpdatedAt: elsewhere.workflow.updatedAt,
    })
    expect((await getDb().workflowVersions.get(versionId))?.definition.name).toBe("Saved elsewhere")
  })

  it("reports the step every publication change takes the draft", async () => {
    const { id, updatedAt } = await draft()
    const published = await publishWorkflow(id, 10)
    expect(published.draft).toEqual({ from: updatedAt, to: (await getWorkflow(id))!.updatedAt })
    expect(published.draft.to).toBeGreaterThan(updatedAt)

    const back = await rollbackWorkflow(id, published.versionId, 20)
    expect(back.draft.from).toBe(published.draft.to)

    const { draft: step } = await unpublishWorkflow(id)
    expect(step).toEqual({ from: back.draft.to, to: (await getWorkflow(id))!.updatedAt })
  })

  it("moves the revision forward when the clock is behind it", async () => {
    const { id } = await draft()
    const ahead = Date.now() + 60_000
    await getDb().workflows.update(id, { updatedAt: ahead })
    expect((await publishWorkflow(id, 10)).draft).toEqual({ from: ahead, to: ahead + 1 })
  })
})

describe("workflows derived from a playbook (ADR-0254)", () => {
  const derivedFrom = {
    kind: "playbook" as const,
    skillId: "skill-review",
    contentHash: "abc123",
    compilerVersion: 1,
    compiledAt: 100,
  }

  async function seedDerived(): Promise<VisualWorkflow> {
    const workflow = await createWorkflow({
      name: "Change review",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })
    const derived: VisualWorkflow = { ...workflow, derivedFrom, readOnly: true }
    await getDb().workflows.put(derived)
    return derived
  }

  it("refuses an editor save and an update, leaving the row untouched", async () => {
    const derived = await seedDerived()

    await expect(replaceWorkflow({ ...derived, name: "Edited" })).rejects.toBeInstanceOf(
      WorkflowReadOnlyError
    )
    await expect(updateWorkflow(derived.id, { name: "Edited" })).rejects.toBeInstanceOf(
      WorkflowReadOnlyError
    )
    expect(await getWorkflow(derived.id)).toEqual(derived)
  })

  it("refuses to publish a derived workflow and mints no skill", async () => {
    const derived = await seedDerived()

    await expect(publishWorkflow(derived.id, 123)).rejects.toBeInstanceOf(WorkflowReadOnlyError)
    expect(
      (await getDb().skills.toArray()).some(
        (skill) => skill.canonicalId === workflowSkillCanonicalId(derived.id)
      )
    ).toBe(false)
    expect((await getWorkflow(derived.id))?.published).toBeUndefined()
  })

  it("never lets an ordinary save mark a row derived or read-only", async () => {
    const workflow = await createWorkflow({
      name: "Plain",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
    })

    await updateWorkflow(workflow.id, {
      derivedFrom,
      readOnly: true,
    } as unknown as WorkflowPatch)
    await replaceWorkflow({ ...(await getWorkflow(workflow.id))!, derivedFrom, readOnly: true })

    const stored = await getWorkflow(workflow.id)
    expect(stored?.derivedFrom).toBeUndefined()
    expect(stored?.readOnly).toBeUndefined()
  })

  it("detaches by duplicating into an ordinary, editable workflow", async () => {
    const derived = await seedDerived()

    const copy = await duplicateAuthoredWorkflow(derived.id)

    expect(copy.id).not.toBe(derived.id)
    expect(copy.derivedFrom).toBeUndefined()
    expect(copy.readOnly).toBeUndefined()
    expect(copy.nodes).toEqual(derived.nodes)
    const renamed = await updateWorkflow(copy.id, { name: "My review" })
    expect(renamed?.name).toBe("My review")
    expect(await getWorkflow(derived.id)).toEqual(derived)
  })
})

describe("staging publication and promotion preflight (Gap 2)", () => {
  it("publishes to staging without altering production, enforces preflight gate, then promotes", async () => {
    const workflow = await createWorkflow({
      name: "Staged flow",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
      credentials: {
        wfcred_api0000000000000: { id: "wfcred_api0000000000000", name: "API" },
      },
      settings: {
        errorPolicy: "stop",
        runOn: { mode: "colocate" },
        timeoutMs: 60_000,
        concurrency: 1,
        retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 100 },
        promotionGate: {
          requireCredentialsReady: true,
        },
      },
    })

    const staged = await publishWorkflowToStaging(workflow.id, 100, { versionName: "v1-rc" })
    expect(staged.sequence).toBe(1)
    expect((await getWorkflow(workflow.id))?.published).toBeUndefined()
    expect((await getWorkflowDeployment(workflow.id, "staging"))?.versionId).toBe(staged.versionId)
    expect(await getWorkflowDeployment(workflow.id, "production")).toBeUndefined()

    // Blocked when required credential is missing.
    await expect(promoteWorkflowVersion(workflow.id, 200)).rejects.toBeInstanceOf(
      WorkflowPromotionBlockedError
    )
    expect((await getWorkflow(workflow.id))?.published).toBeUndefined()

    // Succeeds once the key exists, pointing production to the exact staging version.
    mockCredentialStatus.mockResolvedValue([
      { id: "wfcred_api0000000000000", origin: "https://api.example.com" },
    ])
    const promoted = await promoteWorkflowVersion(workflow.id, 300)
    expect(promoted.versionId).toBe(staged.versionId)
    expect(promoted.preflight.ok).toBe(true)
    expect((await getWorkflow(workflow.id))?.published?.versionId).toBe(staged.versionId)
    expect((await getWorkflowDeployment(workflow.id, "production"))?.versionId).toBe(
      staged.versionId
    )
  })

  /** A workflow whose gate asks for the credential `mockCredentialStatus` reports. */
  async function gated(gate = { requireCredentialsReady: true }) {
    const workflow = await createWorkflow({
      name: "Gated flow",
      nodes: nodesWithInputSchema({ type: "object" }),
      edges: [],
      credentials: {
        wfcred_api0000000000000: { id: "wfcred_api0000000000000", name: "API" },
      },
    })
    return (await updateWorkflow(workflow.id, {
      settings: { ...workflow.settings, promotionGate: gate },
    }))!
  }
  const credentialReady = () =>
    mockCredentialStatus.mockResolvedValue([
      { id: "wfcred_api0000000000000", origin: "https://api.example.com" },
    ])
  const productionVersion = async (id: string) =>
    (await getWorkflowDeployment(id, "production"))?.versionId

  it("holds a direct publish to the promotion gate (WF45)", async () => {
    mockCredentialStatus.mockResolvedValue([])
    const { id } = await gated()
    await expect(publishWorkflow(id, 100)).rejects.toBeInstanceOf(WorkflowPromotionBlockedError)
    expect((await listWorkflowVersionPage(id, { limit: 1 })).total).toBe(0)

    credentialReady()
    const { versionId } = await publishWorkflow(id, 200)
    expect(await productionVersion(id)).toBe(versionId)
  })

  it("refuses a direct publish of a draft saved while it was checked (WF44)", async () => {
    const { id } = await gated()
    mockCredentialStatus.mockImplementation(async () => {
      await updateWorkflow(id, { name: "Saved meanwhile" })
      return [{ id: "wfcred_api0000000000000", origin: "https://api.example.com" }]
    })
    await expect(publishWorkflow(id, 100)).rejects.toBeInstanceOf(WorkflowSaveConflictError)
    expect((await listWorkflowVersionPage(id, { limit: 1 })).total).toBe(0)
  })

  it("changes production only from the state somebody saw (W06)", async () => {
    credentialReady()
    const { id } = await gated()
    const first = await publishWorkflow(id, 100)
    const second = await publishWorkflow(id, 200)
    const seen = { productionRevision: first.deploymentRevision }
    const changed = WorkflowPublicationChangedError

    await expect(rollbackWorkflow(id, first.versionId, 300, seen)).rejects.toBeInstanceOf(changed)
    await expect(unpublishWorkflow(id, seen)).rejects.toBeInstanceOf(changed)
    await expect(
      promoteWorkflowVersion(id, 300, { versionId: first.versionId, ...seen })
    ).rejects.toBeInstanceOf(changed)
    expect(await productionVersion(id)).toBe(second.versionId)

    const now = { productionRevision: second.deploymentRevision }
    await expect(rollbackWorkflow(id, first.versionId, 300, now)).resolves.toMatchObject({
      versionId: first.versionId,
    })
  })

  it("promotes the staging version somebody saw, or nothing (W06)", async () => {
    credentialReady()
    const { id } = await gated()
    const seen = await publishWorkflowToStaging(id, 100)
    const next = await publishWorkflowToStaging(id, 200)
    const promote = (stagingVersionId: string) =>
      promoteWorkflowVersion(id, 300, { stagingVersionId, productionRevision: 0 })

    await expect(promote(seen.versionId)).rejects.toBeInstanceOf(WorkflowPublicationChangedError)
    expect(await productionVersion(id)).toBeUndefined()

    // Staged again while the checks ran: their verdict is not for that version.
    mockCredentialStatus.mockImplementationOnce(async () => {
      await publishWorkflowToStaging(id, 250)
      return [{ id: "wfcred_api0000000000000", origin: "https://api.example.com" }]
    })
    await expect(promote(next.versionId)).rejects.toBeInstanceOf(WorkflowPublicationChangedError)
    expect(await productionVersion(id)).toBeUndefined()
  })

  it("rolls back only to a version that was in production (WF45)", async () => {
    credentialReady()
    const { id } = await gated()
    const first = await publishWorkflow(id, 100)
    const second = await publishWorkflow(id, 200)
    const candidate = await publishWorkflowToStaging(id, 300)
    mockCredentialStatus.mockResolvedValue([])

    await expect(rollbackWorkflow(id, candidate.versionId, 400)).rejects.toThrow(
      /never been in production/
    )
    expect(await productionVersion(id)).toBe(second.versionId)

    // Going back needs no gate: the version passed it when it went live.
    await rollbackWorkflow(id, first.versionId, 500)
    expect(await productionVersion(id)).toBe(first.versionId)
    // Both directions stay open, also after unpublishing.
    await unpublishWorkflow(id)
    await rollbackWorkflow(id, second.versionId, 600)
    expect(await productionVersion(id)).toBe(second.versionId)
  })

  it("publishes a chosen version for the first time through the gate (WF46)", async () => {
    mockCredentialStatus.mockResolvedValue([])
    const { id } = await gated()
    const older = await publishWorkflowToStaging(id, 100)
    await publishWorkflowToStaging(id, 200)

    await expect(
      promoteWorkflowVersion(id, 300, { versionId: older.versionId })
    ).rejects.toBeInstanceOf(WorkflowPromotionBlockedError)
    credentialReady()
    await promoteWorkflowVersion(id, 400, { versionId: older.versionId })
    expect(await productionVersion(id)).toBe(older.versionId)
  })

  it.each([
    [
      "the candidate is replaced and deleted",
      async (id: string, candidate: string) => {
        await publishWorkflowToStaging(id, 150)
        await deleteWorkflowVersion(id, candidate)
      },
    ],
    [
      "another version goes live",
      async (id: string) => {
        await publishWorkflow(id, 150)
      },
    ],
    [
      "the gate gets stricter",
      async (id: string) => {
        const { settings } = (await getWorkflow(id))!
        await updateWorkflow(id, {
          settings: {
            ...settings,
            promotionGate: { requireCredentialsReady: true, requireEval: true },
          },
        })
      },
    ],
  ])("publishes nothing when %s during the check (WF44)", async (_name, meanwhile) => {
    credentialReady()
    const { id } = await gated()
    await publishWorkflow(id, 50)
    const candidate = await publishWorkflowToStaging(id, 100)
    let live: string | undefined
    mockCredentialStatus.mockImplementationOnce(async () => {
      await meanwhile(id, candidate.versionId)
      live = await productionVersion(id)
      return [{ id: "wfcred_api0000000000000", origin: "https://api.example.com" }]
    })

    await expect(promoteWorkflowVersion(id, 200)).rejects.toBeInstanceOf(
      WorkflowPublicationChangedError
    )
    expect(live).toBeDefined()
    expect(await productionVersion(id)).toBe(live)
  })

  it("holds a promotion to the gate the caller has on screen (WF47)", async () => {
    credentialReady()
    const shown = await gated()
    await publishWorkflowToStaging(shown.id, 100)
    await updateWorkflow(shown.id, { name: "Saved elsewhere" })
    await expect(
      promoteWorkflowVersion(shown.id, 200, { expectedUpdatedAt: shown.updatedAt })
    ).rejects.toBeInstanceOf(WorkflowSaveConflictError)
    expect(await productionVersion(shown.id)).toBeUndefined()
  })

  it("never gives a new version the id of a deleted one (WF43)", async () => {
    const { id } = await gated({} as never)
    const first = await publishWorkflow(id, 100)
    const deleted = await publishWorkflowToStaging(id, 200)
    // Staging has to let go of the version before it can be deleted.
    await getDb().workflowDeployments.delete(deleted.deploymentId)
    await deleteWorkflowVersion(id, deleted.versionId)
    await updateWorkflow(id, { variables: { changed: "yes" } })

    const next = await publishWorkflowToStaging(id, 300)
    expect(next.sequence).toBe(deleted.sequence)
    expect(new Set([first.versionId, deleted.versionId, next.versionId]).size).toBe(3)
  })
})
