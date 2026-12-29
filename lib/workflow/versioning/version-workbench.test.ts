jest.mock("@/lib/db/seed", () => ({ seedBuiltIns: jest.fn().mockResolvedValue(undefined) }))

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { defaultWorkflowAppDraft } from "@/lib/db/workflow-apps"
import { createWorkflow, getWorkflow, updateWorkflow } from "@/lib/db/workflows"
import { parseWorkflowImport, parseWorkflowsImport } from "@/lib/workflow/editor/workflow-json"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import { listVersionTargets, recordTarget } from "@/lib/workflow/runtime/target-grants"
import { WorkflowSaveConflictError } from "@/lib/workflow/publish/save-conflict-error"
import type { WorkflowInvocation } from "@cognia/plugin-contract/types/workflow/deployment"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { dependencyLockFields } from "./locked-versions"
import {
  deleteWorkflowVersion,
  exportWorkflowVersion,
  getWorkflowVersionDetails,
  restoreWorkflowVersionToDraft,
  WorkflowVersionInUseError,
} from "./version-workbench"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const mockDeleteUnusedKeys = jest.fn<Promise<void>, [readonly { name: string }[]]>()
jest.mock("@/lib/workflow/credentials/unused-credentials", () => ({
  deleteUnusedHttpCredentials: (removed: readonly { name: string }[]) =>
    mockDeleteUnusedKeys(removed),
}))

describe("workflow version workbench", () => {
  it("restores an immutable definition to the draft without moving production", async () => {
    const workflow = await createWorkflow({ name: "First", nodes: [], edges: [] })
    const first = await publishWorkflow(workflow.id, 10, {
      versionName: "Stable",
      releaseNotes: "Validated production baseline",
    })
    await updateWorkflow(workflow.id, { name: "Second" })
    const second = await publishWorkflow(workflow.id, 20)

    const { updatedAt } = (await getWorkflow(workflow.id))!
    const restored = await restoreWorkflowVersionToDraft(workflow.id, first.versionId, 30)

    expect(restored.name).toBe("First")
    expect(restored.published?.versionId).toBe(second.versionId)
    expect((await getDb().workflowDeployments.get(first.deploymentId))?.versionId).toBe(
      second.versionId
    )
    // A save, so it moves on from the last one whatever the clock says.
    expect((await getWorkflow(workflow.id))?.updatedAt).toBe(updatedAt + 1)
  })

  it("restores what the version was, without what only the draft has (WF50)", async () => {
    const workflow = await createWorkflow({ name: "First", nodes: [], edges: [] })
    const first = await publishWorkflow(workflow.id, 10)
    const gate = { requireCredentialsReady: true }
    await updateWorkflow(workflow.id, {
      name: "Second",
      description: "Later",
      variables: { REGION: "eu" },
      credentials: { api: { id: "cred_1", name: "API" } },
      tags: ["mine"],
      pinData: { step: { ok: true } },
      settings: { ...workflow.settings, concurrency: 9, promotionGate: gate },
    })

    const restored = await restoreWorkflowVersionToDraft(workflow.id, first.versionId)

    expect(restored).toMatchObject({
      name: "First",
      tags: ["mine"],
      pinData: { step: { ok: true } },
    })
    for (const field of ["description", "variables", "credentials"] as const) {
      expect(restored[field]).toBeUndefined()
    }
    expect(restored.settings).toEqual({ ...workflow.settings, promotionGate: gate })
  })

  it("does not restore over a draft saved elsewhere meanwhile (WF50)", async () => {
    const workflow = await createWorkflow({ name: "First", nodes: [], edges: [] })
    const first = await publishWorkflow(workflow.id, 10)
    const shown = (await getWorkflow(workflow.id))!
    await updateWorkflow(workflow.id, { name: "Saved elsewhere" })

    await expect(
      restoreWorkflowVersionToDraft(workflow.id, first.versionId, Date.now(), {
        expectedUpdatedAt: shown.updatedAt,
      })
    ).rejects.toBeInstanceOf(WorkflowSaveConflictError)
    expect((await getWorkflow(workflow.id))?.name).toBe("Saved elsewhere")
  })

  it("exports the exact version with immutable metadata and no secret values", async () => {
    const workflow = await createWorkflow({ name: "Exported", nodes: [], edges: [] })
    const published = await publishWorkflow(workflow.id, 10, {
      versionName: "August release",
      releaseNotes: "Adds the reviewed answer path",
      createdBy: "member:alice",
    })

    const bundle = await exportWorkflowVersion(workflow.id, published.versionId, 40)

    expect(bundle).toMatchObject({
      format: "cognia-workflow-version",
      formatVersion: 1,
      exportedAt: 40,
      workflowVersion: {
        id: published.versionId,
        versionName: "August release",
        releaseNotes: "Adds the reviewed answer path",
        createdBy: "member:alice",
      },
    })
    expect(JSON.stringify(bundle)).not.toContain('"secretValue"')
    // The library and the editor import it as the workflow it holds (WF53).
    const file = JSON.stringify(bundle)
    expect(parseWorkflowsImport(file)).toMatchObject([{ name: "Exported", nodes: [], edges: [] }])
    expect(parseWorkflowImport(file)).toMatchObject({ name: "Exported" })
  })

  it("lets go of the keys only the deleted version named", async () => {
    const workflow = await createWorkflow({ name: "First", nodes: [], edges: [] })
    const first = await publishWorkflow(workflow.id, 10)
    await updateWorkflow(workflow.id, { name: "Second" })
    await publishWorkflow(workflow.id, 20)
    mockDeleteUnusedKeys.mockReset().mockRejectedValueOnce(new Error("keyring locked"))

    await deleteWorkflowVersion(workflow.id, first.versionId)

    expect(await getDb().workflowVersions.get(first.versionId)).toBeUndefined()
    expect(mockDeleteUnusedKeys).toHaveBeenCalledWith([expect.objectContaining({ name: "First" })])
  })

  it("forgets what the deleted version was allowed to act on, and only that", async () => {
    const workflow = await createWorkflow({ name: "First", nodes: [], edges: [] })
    const first = await publishWorkflow(workflow.id, 10)
    await updateWorkflow(workflow.id, { name: "Second" })
    const second = await publishWorkflow(workflow.id, 20)
    for (const versionId of [first.versionId, second.versionId])
      await recordTarget({
        workflowId: workflow.id,
        versionId,
        pluginId: "p",
        target: { id: "phone", label: "Phone" },
      })

    await deleteWorkflowVersion(workflow.id, first.versionId)

    expect(await listVersionTargets(first.versionId)).toEqual([])
    expect(await listVersionTargets(second.versionId)).toHaveLength(1)
  })

  it("reports references and refuses to delete versions used by app releases", async () => {
    const workflow = await createWorkflow({ name: "Referenced", nodes: [], edges: [] })
    const first = await publishWorkflow(workflow.id, 10)
    await updateWorkflow(workflow.id, { name: "Current" })
    await publishWorkflow(workflow.id, 20)
    await getDb().workflowAppReleases.put({
      id: "release_1",
      appId: "app_1",
      accountId: "local_acct_a",
      workflowId: workflow.id,
      appKind: "workflow",
      sequence: 1,
      appDraftRevision: 1,
      versionId: first.versionId,
      versionDigest: "wfv1:test",
      deploymentId: first.deploymentId,
      deploymentRevision: 1,
      workflowInterface: {},
      dependencyLock: { workflows: {}, indexes: {} },
      snapshot: {
        ...defaultWorkflowAppDraft("workflow"),
        localized: { en: { title: "App" }, "zh-CN": { title: "应用" } },
      },
      createdAt: 10,
    })

    const details = await getWorkflowVersionDetails(workflow.id, first.versionId)
    expect(details.references.appReleases).toBe(1)
    expect(details.deletable).toBe(false)
    await expect(deleteWorkflowVersion(workflow.id, first.versionId)).rejects.toBeInstanceOf(
      WorkflowVersionInUseError
    )
  })

  it("detects nested dependency locks and deletes an unreferenced non-current version", async () => {
    const child = await createWorkflow({ name: "Child", nodes: [], edges: [] })
    const childFirst = await publishWorkflow(child.id, 10)
    await updateWorkflow(child.id, { name: "Child current" })
    await publishWorkflow(child.id, 20)

    const parent = await createWorkflow({ name: "Parent", nodes: [], edges: [] })
    const parentRelease = await publishWorkflow(parent.id, 30)
    await getDb().workflowInvocations.put({
      id: "invocation_1",
      accountId: "local_acct_a",
      entrypoint: "portal",
      caller: "member:alice",
      deploymentId: parentRelease.deploymentId,
      deploymentRevision: 1,
      versionId: parentRelease.versionId,
      status: "completed",
      ...dependencyLockFields({
        workflows: {
          child: {
            workflowId: child.id,
            versionId: childFirst.versionId,
            deploymentId: childFirst.deploymentId,
            deploymentRevision: 1,
          },
        },
        indexes: {},
      }),
      createdAt: 30,
      updatedAt: 30,
    })

    await expect(deleteWorkflowVersion(child.id, childFirst.versionId)).rejects.toThrow(
      /dependency lock/
    )
    await getDb().workflowInvocations.delete("invocation_1")
    await expect(deleteWorkflowVersion(child.id, childFirst.versionId)).resolves.toBeUndefined()
    expect(await getDb().workflowVersions.get(childFirst.versionId)).toBeUndefined()
  })

  it("counts what refers to a version without reading runs or invocations (WF69)", async () => {
    const workflow = await createWorkflow({ name: "Used", nodes: [], edges: [] })
    const first = await publishWorkflow(workflow.id, 10)
    const second = await publishWorkflow(workflow.id, 20)
    const pinned = { lockedVersionIds: [first.versionId] }
    const row = { workflowId: workflow.id, status: "succeeded", startedAt: 1 }
    await getDb().workflowRuns.bulkPut([
      { ...row, id: "ran_first", versionId: first.versionId },
      { ...row, id: "ran_second", versionId: second.versionId },
      { ...row, id: "pinned_first", versionId: second.versionId, ...pinned },
    ] as WorkflowRunRow[])
    await getDb().workflowInvocations.bulkPut([
      { id: "i1", versionId: first.versionId },
      { id: "i2", versionId: second.versionId, ...pinned },
    ] as WorkflowInvocation[])
    const read = jest.fn(<T>(value: T) => value)
    const tables = [getDb().workflowRuns, getDb().workflowInvocations]
    tables.forEach((table) => table.hook("reading", read))
    try {
      const details = await getWorkflowVersionDetails(workflow.id, first.versionId)
      expect(details.references).toEqual({
        deployments: 0,
        appReleases: 0,
        invocations: 1,
        runs: 1,
        conversations: 0,
        dependencyLocks: 2,
      })
      expect(details.deleteBlockers).toEqual(["invocation", "run history", "dependency lock"])
    } finally {
      tables.forEach((table) => table.hook("reading").unsubscribe(read))
    }
    expect(read).not.toHaveBeenCalled()
  })

  it("refuses to delete a sub-workflow version still pinned by another workflow's production App release (ADV-04)", async () => {
    const child = await createWorkflow({ name: "Child", nodes: [], edges: [] })
    const childV1 = await publishWorkflow(child.id, 10)
    await updateWorkflow(child.id, { name: "Child v2" })
    await publishWorkflow(child.id, 20)

    const parent = await createWorkflow({ name: "Parent", nodes: [], edges: [] })
    const parentV1 = await publishWorkflow(parent.id, 30)
    await getDb().workflowAppReleases.put({
      id: "parent_release_1",
      appId: "parent_app_1",
      accountId: "local_acct_a",
      workflowId: parent.id,
      appKind: "workflow",
      sequence: 1,
      appDraftRevision: 1,
      versionId: parentV1.versionId,
      versionDigest: "wfv1:parent",
      deploymentId: parentV1.deploymentId,
      deploymentRevision: 1,
      workflowInterface: {},
      dependencyLock: {
        workflows: {
          sub_step: {
            workflowId: child.id,
            versionId: childV1.versionId,
            deploymentId: childV1.deploymentId,
            deploymentRevision: 1,
          },
        },
        indexes: {},
      },
      snapshot: {
        ...defaultWorkflowAppDraft("workflow"),
        localized: { en: { title: "Parent App" }, "zh-CN": { title: "父应用" } },
      },
      createdAt: 30,
    })

    const details = await getWorkflowVersionDetails(child.id, childV1.versionId)
    expect(details.deletable).toBe(false)
    expect(details.references.dependencyLocks).toBe(1)
    expect(details.deleteBlockers).toContain("dependency lock")
    await expect(deleteWorkflowVersion(child.id, childV1.versionId)).rejects.toThrow(
      /dependency lock/
    )
    expect(await getDb().workflowVersions.get(childV1.versionId)).toBeDefined()
  })
})
